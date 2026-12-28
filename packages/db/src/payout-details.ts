import { CONFIRM_LINK_SECONDS, NO_PAYOUT_COUNTRIES, NOTICE_DAYS } from '@sp/config';
import {
  accountCountry,
  bankAccountOf,
  bankDetailsMatch,
  hashAccount,
  hashBankDetails,
  hashLikeAccounts,
  openAccountEnding,
  sealAccountEnding,
  sealBankDetails,
  uuidv7,
  type BankDetails,
  type KeyedHash,
  type Keyring,
  type NoticeText,
  type PayeeScreener,
} from '@sp/domain';
import type postgres from 'postgres';

import {
  AccountChangeError,
  changeAccount,
  founderActor,
  type AccountChange,
} from './account-change';
import { simplifiedAddress } from './accounts';
import { writeAudit } from './audit';
import { openQueueItem } from './founder-queue';
import { payoutHolds, placeHold, releaseHold } from './holds';
import { queueMessage, type TransactionalQueue } from './messages';
import { tellCreator } from './notices';
import {
  HOLD_ACTION,
  matchIsOpen,
  PAYEE_HOLDS,
  payeeHoldItem,
  sameAccount,
  type PayeeHoldReason,
} from './payee-record';
import { checkReferralsOf } from './referral-checks';
import type { HoldReason } from './schema/ledger';
import { hasShownMoney, shownBalances, stillWithUs } from './shown-money';
import { recipientState } from './suppressions';

/**
 * Whose account a streamer is paid to (plan 7.4, P10; Creator Terms 16). They give it on their
 * dashboard once they have earned something, and an email with a link goes to their address each time.
 *
 * - **The first details** count as soon as they open the link. If they never do, they count 7 days after
 *   that email went out, unless it came back: then a founder has to know them first.
 * - **A change** counts only when they open the link, within 24 hours, and then holds their next payout
 *   for 7 days. Until then the old details stay in use.
 *
 * So somebody who got at the Twitch or Google account alone is not paid before the streamer has had a
 * week to tell us, and never by a change. What a thief does first who has the mailbox as well
 * (`aboutToWatch`) holds the first details for 7 days too, and brings a founder to look.
 *
 * No version is ever changed, and no job but the one that writes the bank's file opens one.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

/** The template of the email with the link. */
export const PAYOUT_DETAILS_TEMPLATE_ID = 'payout.details_confirm';

/** Who the 7 days are counted for: `hold_events.actor`. */
const ACTOR = 'system:payout-details';
const DAY_MS = 86_400_000;

export interface PayoutDetailsKeys {
  sealing: Keyring;
  accounts: Keyring;
}

/** Somebody's details as people are shown them: never more of the account than its end. */
export interface ShownDetails {
  /** The legal name of the account's owner. */
  name: string;
  country: string;
  /** The end of the account number: `•••• 4821`. */
  ending: string;
}

interface SealedDetails {
  version: number;
  name: string;
  country: string;
  ending: Buffer;
  keyVersion: number;
}

const shown = (sealing: Keyring, creatorId: string, details: SealedDetails): ShownDetails => {
  const { version, name, country, ending, keyVersion } = details;
  const sealed = { ciphertext: ending, keyVersion };
  return { name, country, ending: openAccountEnding(sealing, sealed, { creatorId, version }) };
};

/** The keyed hash of an account: two are the same one only when a single key made both. */
interface AccountHash {
  accountHash: string;
  hashVersion: number;
}

const isSameAccount = (a: AccountHash, b: AccountHash): boolean =>
  a.accountHash === b.accountHash && a.hashVersion === b.hashVersion;

interface Profile extends SealedDetails, AccountHash {
  id: string;
  detailsHash: string;
  /** When they began to count; null for first ones whose link nobody has opened yet. */
  verifiedAt: Date | null;
  checkedAt: Date | null;
  returnedAt: Date | null;
}

const newestProfile = async (sql: Sql, creatorId: string): Promise<Profile | null> => {
  const [row] = await sql<Profile[]>`
    SELECT id, version, payout_name AS name, country, details_hmac AS "detailsHash",
      account_hmac AS "accountHash", hmac_key_version AS "hashVersion", ending_encrypted AS ending,
      key_version AS "keyVersion",
      verified_at AS "verifiedAt", sanctions_checked_at AS "checkedAt",
      needs_update_at AS "returnedAt"
    FROM payout_profiles WHERE creator_id = ${creatorId} ORDER BY version DESC LIMIT 1
  `;
  return row ?? null;
};

/**
 * Has a new version's name checked (16.5). It can be paid once it is: at once when the list knows
 * nobody of that name, and otherwise when a founder has looked (`payee_check` in the queue). It ends no
 * hold: whoever is held for a match stays so under another name, until a founder ends that.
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

/** What makes new bank details worth a founder's look. */
export type WatchedChange =
  /** The account got another address. */
  | 'new_address'
  /** Another Twitch or Google account signed in to it, and can from then on. */
  | 'new_sign_in'
  /** A founder changed how they sign in, because somebody asked for it in the streamer's name. */
  | 'we_changed'
  /** It was closed, and somebody came back to it. */
  | 'came_back'
  /** A payout is on its way to the account before, which can be the thief's. */
  | 'under_way'
  /** Another streamer gave the very same account. */
  | 'shared_account';

export interface Watched {
  why: WatchedChange;
  at: Date;
  /** For a new sign-in: with which of them. */
  provider?: 'twitch' | 'google';
}

/**
 * What happened to the account that a thief has to do before they can be paid, each kind of it once and
 * the latest first. A thief with the mailbox adds a sign-in of their own, and one with the sign-in alone
 * closes the account and comes back to it with another address.
 *
 * It counts until the first details that follow it, however long ago it was: somebody who waits is not
 * forgotten, and first details can often be given only months after the sign-up. Of a new sign-in that
 * would find everybody who added their other platform, so there it is 30 days, and their dashboard
 * tells them of it (`noteAddedSignIn`).
 */
async function aboutToWatch(
  tx: postgres.TransactionSql,
  creatorId: string,
  /** When the details before these began to count; null when these are the first. */
  before: Date | null,
  now: Date,
): Promise<Watched[]> {
  const recent = new Date(now.getTime() - NOTICE_DAYS.bankWatch * DAY_MS);
  const since = before === null ? new Date(0) : before < recent ? before : recent;
  const rows = await tx<{ why: WatchedChange; at: Date; provider: 'twitch' | 'google' | null }[]>`
    SELECT * FROM (
      SELECT DISTINCT ON (why) why, at, provider FROM (
        SELECT CASE a.action WHEN 'user.email_change' THEN 'new_address'
                             WHEN 'creator.sign_in_add' THEN 'new_sign_in'
                             ELSE 'we_changed' END AS why, a.at, a.after->>'provider' AS provider
        FROM audit_log a JOIN creators c ON c.id = ${creatorId}
        WHERE a.at > CASE a.action WHEN 'creator.sign_in_add' THEN ${recent}::timestamptz
                                   ELSE ${since}::timestamptz END
          AND ((a.action = 'user.email_change' AND a.entity = 'user:' || c.user_id)
            OR (a.entity = 'creator:' || c.id AND a.action IN (
              'creator.sign_in_add', 'creator.sign_in_change', 'creator.second_account_close')))
        UNION ALL
        SELECT 'came_back', reopened_at, NULL FROM creator_closures
        WHERE creator_id = ${creatorId} AND reopened_at > ${since}
      ) AS changes ORDER BY why, at DESC
    ) AS latest ORDER BY at DESC
  `;
  return rows.map(({ provider, ...change }) => ({ ...change, ...(provider ? { provider } : {}) }));
}

/**
 * Whether another streamer gave the very same account (plan 7.4, 13): families and agencies do, and so
 * does somebody who got into several streamers' accounts. Of two at the same moment, the second waits
 * here, and then finds the first.
 */
async function isShared(
  tx: postgres.TransactionSql,
  profileId: string,
  { hash }: KeyedHash,
): Promise<boolean> {
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`payout_account:${hash}`}, 0))`;
  const others = await tx`
    SELECT 1 FROM payout_profiles mine JOIN payout_profiles theirs
      ON theirs.creator_id <> mine.creator_id AND ${sameAccount(tx, 'theirs', 'mine')}
    WHERE mine.id = ${profileId} LIMIT 1
  `;
  return others.length > 0;
}

/** Has a founder look at a new version, once, for all the reasons that there are. */
async function watch(
  tx: postgres.TransactionSql,
  profileId: string,
  watched: readonly Watched[],
  now: Date,
): Promise<void> {
  if (watched.length === 0) return;
  await openQueueItem(tx, {
    kind: 'new_details',
    subject: `payout_profile:${profileId}`,
    evidence: {
      reasons: watched.map(({ why, at, provider = null }) => ({
        ...{ why, at: at.toISOString(), provider },
      })),
    },
    now,
  });
}

/** What tells them that their next payout waits, and what to do if this was not them. */
export type BankChangeNotice = (about: {
  since: Date;
  /** These are the first details that they gave. */
  first: boolean;
  /** A payout is on its way to the account before this one. */
  underWay: boolean;
}) => NoticeText;

export interface GivenDetails {
  creatorId: string;
  name: string;
  country: string;
  bank: BankDetails;
}

const sameAs = (keys: PayoutDetailsKeys, current: Profile | null, given: GivenDetails): boolean =>
  current !== null &&
  // First ones whose link nobody has opened: they may need another.
  current.verifiedAt !== null &&
  !current.returnedAt &&
  current.name === given.name &&
  current.country === given.country &&
  bankDetailsMatch(keys.accounts, given.bank, {
    hash: current.detailsHash,
    keyVersion: current.hashVersion,
  });

/** Whether these are the very details that we have, in every part of them: then there is nothing to do. */
export const haveTheseDetails = async (
  sql: Sql,
  keys: PayoutDetailsKeys,
  given: GivenDetails,
): Promise<boolean> => sameAs(keys, await newestProfile(sql, given.creatorId), given);

export type SavedDetails =
  /** Their first: they count once they open the link that is on its way, or a week after it. */
  | 'first_link_sent'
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
  deps: { keys: PayoutDetailsKeys; screener: PayeeScreener },
  input: GivenDetails & { requestId: string; now: Date },
): Promise<SavedDetails> {
  const { keys, screener } = deps;
  const { creatorId, name, country, bank, requestId, now } = input;
  if (NO_PAYOUT_COUNTRIES.has(country)) return 'blocked_country';
  if (NO_PAYOUT_COUNTRIES.has(accountCountry(bank))) return 'blocked_account';
  return sql.begin(async (tx) => {
    const [creator] = await tx<{ email: string }[]>`
      SELECT u.email FROM creators c JOIN users u ON u.id = c.user_id
      WHERE c.id = ${creatorId} FOR UPDATE OF c
    `;
    if (!creator) throw new Error('no such creator');
    const newest = await newestProfile(tx, creatorId);
    if (!newest && !(await hasShownMoney(tx, creatorId, now))) return 'nothing_earned';
    if (sameAs(keys, newest, input)) return 'unchanged';
    const { suppression } = await recipientState(tx, creator.email, now);
    if (suppression !== null && suppression !== 'unsubscribe') return 'email_stopped';

    const version = (newest?.version ?? 0) + 1;
    const of = { creatorId, version };
    const sealed = sealBankDetails(keys.sealing, bank, of);
    const account = hashAccount(keys.accounts, bankAccountOf(bank));
    const { id: messageId } = await queueMessage(tx, queue, {
      kind: 'confirm',
      recipient: creator.email,
      creatorId,
      templateId: PAYOUT_DETAILS_TEMPLATE_ID,
      idempotencyKey: `payout_details:${uuidv7()}`,
      requestId,
      now,
    });
    const row = {
      creator_id: creatorId,
      version,
      message_id: messageId,
      bank_details_encrypted: sealed.ciphertext,
      ending_encrypted: sealAccountEnding(keys.sealing, bank, of).ciphertext,
      key_version: sealed.keyVersion,
      account_hmac: account.hash,
      details_hmac: hashBankDetails(keys.accounts, bank).hash,
      account_end_hmac: hashLikeAccounts(keys.accounts, bank).hash,
      hmac_key_version: account.keyVersion,
      payout_name: name,
      country,
      created_at: now,
    };
    // One waits at a time: the link of an earlier one leads nowhere from now on.
    await tx`DELETE FROM payout_detail_changes WHERE creator_id = ${creatorId}`;
    if (newest?.verifiedAt) {
      await tx`INSERT INTO payout_detail_changes ${tx(row)}`;
      return 'link_sent';
    }

    const [added] = await tx<{ id: string }[]>`INSERT INTO payout_profiles ${tx(row)} RETURNING id`;
    const id = added?.id ?? '';
    const checked = await screen(tx, screener, { id, name, country }, now);
    // What was not to compare with an inviter's account before can be now (P33).
    await checkReferralsOf(tx, creatorId, now);
    const watched = await aboutToWatch(tx, creatorId, null, now);
    if (await isShared(tx, id, account)) watched.push({ why: 'shared_account', at: now });
    await watch(tx, id, watched, now);
    await writeAudit(
      tx,
      {
        actor: ACTOR,
        action: 'payout_profile.add',
        entity: `creator:${creatorId}`,
        before: null,
        after: { version, checked, message: messageId, watched: watched.map(({ why }) => why) },
      },
      now,
    );
    return 'first_link_sent';
  });
}

/** Where a link to new bank details stands. */
export type DetailsLinkState =
  /** It can be confirmed. */
  | 'waiting'
  /** These details count. */
  | 'done'
  /** They counted, and the bank sent a payout to them back. */
  | 'refused'
  /** It was confirmed, and the details were changed again since. */
  | 'outdated'
  | 'expired'
  /** Other details were given after it, and it was not opened before. */
  | 'replaced'
  /** They are signed in to another account than the one that asked. */
  | 'other_account';

export interface DetailsLink {
  state: DetailsLinkState;
  /** These are the first that they gave: nothing counted before them. */
  first: boolean;
  /** The details that it is about, as long as they wait for it or count. */
  details: ShownDetails | null;
  /** Those that count now; null before the first do. */
  current: ShownDetails | null;
  /** Both name one account: only the name, the country or the bank's branch is another. */
  sameAccount: boolean;
  /** The end of an account that a payout is on its way to, and that is not the one in `details` (16.7). */
  underWay: string | null;
}

/** Where the link in the email `messageId` stands for the creator who opened it; null if it is none. */
export async function payoutDetailsLinkState(
  sql: Sql,
  sealing: Keyring,
  { messageId, creatorId, now }: { messageId: string; creatorId: string; now: Date },
): Promise<DetailsLink | null> {
  const [mail] = await sql<{ asker: string; askedAt: Date }[]>`
    SELECT creator_id AS asker, created_at AS "askedAt" FROM messages
    WHERE id = ${messageId} AND template_id = ${PAYOUT_DETAILS_TEMPLATE_ID}
  `;
  if (!mail) return null;
  const nothing = {
    first: false,
    details: null,
    current: null,
    sameAccount: false,
    underWay: null,
  };
  if (mail.asker !== creatorId) return { ...nothing, state: 'other_account' };
  const newest = await newestProfile(sql, creatorId);
  const counting = newest?.verifiedAt ? newest : null;
  const current = counting && shown(sealing, creatorId, counting);
  const [found] = await sql<
    (SealedDetails &
      AccountHash & {
        askedAt: Date;
        profileId: string | null;
        verifiedAt: Date | null;
        first: boolean;
      })[]
  >`
    SELECT version, payout_name AS name, country, ending_encrypted AS ending,
      key_version AS "keyVersion", account_hmac AS "accountHash", hmac_key_version AS "hashVersion",
      created_at AS "askedAt", NULL::uuid AS "profileId", NULL::timestamptz AS "verifiedAt",
      false AS first
    FROM payout_detail_changes WHERE message_id = ${messageId}
    UNION ALL
    SELECT p.version, p.payout_name, p.country, p.ending_encrypted, p.key_version, p.account_hmac,
      p.hmac_key_version, p.created_at, p.id, p.verified_at, NOT EXISTS (
        SELECT FROM payout_profiles b
        WHERE b.creator_id = p.creator_id AND b.version < p.version AND b.verified_at IS NOT NULL
      )
    FROM payout_profiles p WHERE p.message_id = ${messageId}
  `;
  if (!found) {
    // Gone, either because it was not opened in time or because other details took its place.
    const [later] = await sql`
      SELECT 1 FROM payout_detail_changes
      WHERE creator_id = ${creatorId} AND created_at > ${mail.askedAt}
      UNION ALL
      SELECT 1 FROM payout_profiles
      WHERE creator_id = ${creatorId} AND created_at > ${mail.askedAt}
      LIMIT 1
    `;
    return { ...nothing, state: later ? 'replaced' : 'expired', current };
  }
  const { profileId, askedAt, verifiedAt, first } = found;
  if (profileId && profileId !== newest?.id) {
    return { ...nothing, state: verifiedAt ? 'outdated' : 'replaced', current };
  }
  // First details count by themselves after a while, so until then their link works.
  const over =
    profileId === null && now.getTime() - askedAt.getTime() >= CONFIRM_LINK_SECONDS * 1000;
  const state = verifiedAt
    ? newest?.returnedAt
      ? 'refused'
      : 'done'
    : over
      ? 'expired'
      : 'waiting';
  const under = await payoutUnderWay(sql, sealing, creatorId);
  return {
    ...{ state, first, current },
    details: shown(sealing, creatorId, found),
    sameAccount: counting !== null && isSameAccount(counting, found),
    underWay: under && !isSameAccount(under, found) ? under.ending : null,
  };
}

/** The end of the account that a payout went to, as the email about it names it. */
export async function payoutAccount(
  sql: Sql,
  sealing: Keyring,
  payoutId: string,
): Promise<string | null> {
  const [found] = await sql<(SealedDetails & { creatorId: string })[]>`
    SELECT d.creator_id AS "creatorId", d.version, d.payout_name AS name, d.country,
      d.ending_encrypted AS ending, d.key_version AS "keyVersion"
    FROM payouts p JOIN payout_profiles d ON d.id = p.payout_profile_id WHERE p.id = ${payoutId}
  `;
  return found ? shown(sealing, found.creatorId, found).ending : null;
}

/**
 * A payout of a streamer that a founder has approved, and that neither arrived nor failed yet: it goes to
 * the account that it was approved with, whatever they have changed since (16.7).
 */
async function payoutUnderWay(
  sql: Sql,
  sealing: Keyring,
  creatorId: string,
): Promise<(AccountHash & { ending: string }) | null> {
  const [row] = await sql<(SealedDetails & AccountHash)[]>`
    SELECT d.version, d.payout_name AS name, d.country, d.ending_encrypted AS ending,
      d.key_version AS "keyVersion", d.account_hmac AS "accountHash",
      d.hmac_key_version AS "hashVersion"
    FROM payouts p
    JOIN payout_batches b ON b.id = p.batch_id AND b.status IN ('approved', 'exported')
    JOIN payout_profiles d ON d.id = p.payout_profile_id
    WHERE p.creator_id = ${creatorId} AND p.status IN ('included', 'exported')
    ORDER BY b.period DESC LIMIT 1
  `;
  if (!row) return null;
  const { accountHash, hashVersion } = row;
  return { accountHash, hashVersion, ending: shown(sealing, creatorId, row).ending };
}

/** What new details do to the payouts of somebody, from the moment on which they count. */
async function begin(
  tx: postgres.TransactionSql,
  queue: TransactionalQueue,
  notice: BankChangeNotice,
  hold: { creatorId: string; first: boolean; underWay: boolean; messageId: string },
  { requestId, now }: { requestId: string; now: Date },
): Promise<void> {
  const { creatorId, first, underWay, messageId } = hold;
  await placeHold(tx, { creatorId }, { reason: 'bank_change', actor: ACTOR, now });
  await tellCreator(tx, queue, {
    creatorId,
    notice: notice({ since: now, first, underWay }),
    key: `bank_change:${messageId}`,
    requestId,
    now,
  });
}

/**
 * Makes the details count whose link their streamer opened, if that link still can. From then on payouts
 * go there: after a change once 7 days are over, which they are told of (16.6 (d), 27.2), and to the first
 * ones at once, unless something came before them that a thief has to do (16.9).
 */
export async function confirmPayoutDetails(
  sql: postgres.Sql,
  queue: TransactionalQueue,
  deps: { sealing: Keyring; screener: PayeeScreener; notice: BankChangeNotice },
  input: { messageId: string; creatorId: string; requestId: string; now: Date },
): Promise<DetailsLinkState | null> {
  const { messageId, creatorId, now } = input;
  return sql.begin(async (tx) => {
    await tx`SELECT 1 FROM creators WHERE id = ${creatorId} FOR UPDATE`;
    // Read once the account is ours to change: of two presses, the second finds it done.
    const link = await payoutDetailsLinkState(tx, deps.sealing, input);
    if (link?.state !== 'waiting') return link?.state ?? null;
    const entity = `creator:${creatorId}`;
    const reason = 'They opened the link that we sent to their address';
    const audit = (action: string, before: object | null, after: object) =>
      writeAudit(tx, { actor: ACTOR, action, entity, before, after, reason }, now);

    if (link.first) {
      const [first] = await tx<{ id: string; version: number }[]>`
        UPDATE payout_profiles SET verified_at = ${now} WHERE message_id = ${messageId}
        RETURNING id, version
      `;
      if (!first) throw new Error('the details went while their account was held');
      const watched = await aboutToWatch(tx, creatorId, null, now);
      await watch(tx, first.id, watched, now);
      if (watched.length > 0) {
        const hold = { creatorId, first: true, underWay: false, messageId };
        await begin(tx, queue, deps.notice, hold, input);
      }
      await audit('payout_profile.confirm', null, {
        ...{ version: first.version, message: messageId, watched: watched.map(({ why }) => why) },
      });
      return 'done';
    }

    const before = await newestProfile(tx, creatorId);
    const [added] = await tx<
      { id: string; version: number; name: string; country: string; hash: string; key: number }[]
    >`
      WITH change AS (DELETE FROM payout_detail_changes WHERE message_id = ${messageId} RETURNING *)
      INSERT INTO payout_profiles (creator_id, version, bank_details_encrypted, ending_encrypted,
        key_version, account_hmac, details_hmac, account_end_hmac, hmac_key_version, payout_name,
        country, verified_at, message_id, created_at)
      SELECT creator_id, version, bank_details_encrypted, ending_encrypted, key_version, account_hmac,
        details_hmac, account_end_hmac, hmac_key_version, payout_name, country, ${now}, message_id,
        created_at
      FROM change
      RETURNING id, version, payout_name AS name, country, account_hmac AS hash,
        hmac_key_version AS key
    `;
    if (!added) throw new Error('the change went while its account was held');
    const checked = await screen(tx, deps.screener, added, now);
    await checkReferralsOf(tx, creatorId, now);
    const underWay = link.underWay !== null;
    await begin(tx, queue, deps.notice, { creatorId, first: false, underWay, messageId }, input);
    const watched = await aboutToWatch(tx, creatorId, before?.verifiedAt ?? null, now);
    if (underWay) watched.unshift({ why: 'under_way', at: now });
    if (await isShared(tx, added.id, { hash: added.hash, keyVersion: added.key })) {
      watched.push({ why: 'shared_account', at: now });
    }
    await watch(tx, added.id, watched, now);
    await audit('payout_profile.change', before && { version: before.version }, {
      ...{ version: added.version, checked, message: messageId },
      watched: watched.map(({ why }) => why),
    });
    return 'done';
  });
}

/** What the dashboard shows of somebody's payout details (design 7.3). */
export interface PayoutDetails {
  /** Whether we ask for them: once they have earned something, or gave them before. */
  asked: boolean;
  /** No payout has taken all of it along yet, as their Money page has it (`shownBalances`). */
  owed: boolean;
  current:
    | (ShownDetails & {
        /**
         * `ready` to be paid to; `unconfirmed` for first details whose link nobody has opened;
         * `checking` while a founder looks at the name; `returned` when the last payout could not be
         * made, until they give new ones; `held` while a founder holds their payouts over the name or
         * these details; `blocked` while we may not send money to that country.
         */
        state: 'ready' | 'unconfirmed' | 'checking' | 'returned' | 'held' | 'blocked';
        /** A founder holds their payouts, whatever else is so with the details. */
        onHold: boolean;
        /** Until when new details hold the next payout; null when they do not. */
        heldUntil: Date | null;
        /** When unconfirmed ones count without the link; null while our email has not gone out. */
        countsFrom: Date | null;
      })
    | null;
  /** A change that waits for the link to be opened. */
  waiting: { ending: string; until: Date } | null;
  /** The end of another account, when a payout is on its way there. */
  underWay: string | null;
}

const daysAfter = (at: Date): Date => new Date(at.getTime() + NOTICE_DAYS.bankChange * DAY_MS);

export async function payoutDetails(
  sql: Sql,
  sealing: Keyring,
  creatorId: string,
  now: Date,
): Promise<PayoutDetails> {
  const [profile, [change], earned, balances, holds, under, [mail]] = await Promise.all([
    newestProfile(sql, creatorId),
    sql<(SealedDetails & { askedAt: Date })[]>`
      SELECT ending_encrypted AS ending, key_version AS "keyVersion", version, payout_name AS name,
        country, created_at AS "askedAt"
      FROM payout_detail_changes
      WHERE creator_id = ${creatorId}
        AND created_at > ${new Date(now.getTime() - CONFIRM_LINK_SECONDS * 1000)}
    `,
    hasShownMoney(sql, creatorId, now),
    shownBalances(sql, creatorId, now),
    payoutHolds(sql, creatorId),
    payoutUnderWay(sql, sealing, creatorId),
    sql<{ sentAt: Date | null; match: boolean }[]>`
      SELECT (
        SELECT m.sent_at FROM payout_profiles p JOIN messages m ON m.id = p.message_id
        WHERE p.creator_id = ${creatorId} ORDER BY p.version DESC LIMIT 1
      ) AS "sentAt", ${matchIsOpen(sql, sql`${creatorId}::uuid`)} AS match
    `,
  ]);
  const heldFor = (reason: HoldReason) => holds.some((hold) => hold.reason === reason);
  const onHold = PAYEE_HOLDS.some(heldFor);
  const stateOf = ({ country, returnedAt, checkedAt, verifiedAt }: Profile) => {
    if (NO_PAYOUT_COUNTRIES.has(country)) return 'blocked';
    // What the bank said of the account stands, also while something else holds the payouts.
    if (returnedAt) return 'returned';
    if (onHold) return 'held';
    if (!verifiedAt) return 'unconfirmed';
    return checkedAt && !mail?.match ? 'ready' : 'checking';
  };
  const { sentAt = null } = mail ?? {};
  return {
    asked: earned || profile !== null,
    owed: stillWithUs(balances) > 0n,
    current: profile && {
      ...shown(sealing, creatorId, profile),
      ...{ state: stateOf(profile), onHold },
      heldUntil:
        profile.verifiedAt && heldFor('bank_change') ? daysAfter(profile.verifiedAt) : null,
      countsFrom: !profile.verifiedAt && sentAt ? daysAfter(sentAt) : null,
    },
    waiting: change
      ? {
          ending: shown(sealing, creatorId, change).ending,
          until: new Date(change.askedAt.getTime() + CONFIRM_LINK_SECONDS * 1000),
        }
      : null,
    underWay: under && !(profile && isSameAccount(under, profile)) ? under.ending : null,
  };
}

/**
 * What time does to bank details: it ends the hold of whoever's new ones are 7 days old, makes first ones
 * count whose link nobody opened (`countFirstDetails`), and forgets changes whose link was not opened in
 * time. Run before a batch is drafted and often besides; true if anything was done.
 */
export async function settlePayoutDetails(sql: postgres.Sql, now: Date): Promise<boolean> {
  const { count: forgotten } = await sql`
    DELETE FROM payout_detail_changes
    WHERE created_at <= ${new Date(now.getTime() - CONFIRM_LINK_SECONDS * 1000)}
  `;
  const counted = await countFirstDetails(sql, now);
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
      if (profile?.verifiedAt && daysAfter(profile.verifiedAt) > now) return;
      await releaseHold(tx, { creatorId }, { reason: 'bank_change', actor: ACTOR, now });
    });
  }
  return forgotten > 0 || counted || over.length > 0;
}

/**
 * First details whose link nobody has opened (16.9). They count 7 days after the email with it went out:
 * its reader had that long to say that they are not theirs. If it came back or never could go, nobody was
 * told, so the payouts wait until a founder knows whose details these are. That email outlasts the account
 * if it closes meanwhile (`first_details_wait_for`), so a last payout waits no longer than any other.
 */
async function countFirstDetails(sql: postgres.Sql, now: Date): Promise<boolean> {
  const waiting = await sql<{ id: string; creatorId: string; lost: boolean }[]>`
    SELECT * FROM (
      SELECT p.id, p.creator_id AS "creatorId", m.sent_at AS sent, (
        m.id IS NULL OR m.cancelled_at IS NOT NULL
        OR EXISTS (SELECT FROM email_harm h WHERE h.provider_id = m.provider_id AND h.reason = 'bounce')
        OR EXISTS (
          SELECT FROM suppressions s WHERE s.email_normalized = ${simplifiedAddress(sql, 'u')}
            AND s.reason <> 'unsubscribe'
        )
      ) AS lost
      FROM payout_profiles p JOIN creators c ON c.id = p.creator_id JOIN users u ON u.id = c.user_id
      LEFT JOIN messages m ON m.id = p.message_id
      WHERE p.verified_at IS NULL AND NOT EXISTS (
        SELECT FROM payout_profiles n WHERE n.creator_id = p.creator_id AND n.version > p.version
      )
    ) AS first
    WHERE lost OR sent <= ${new Date(now.getTime() - NOTICE_DAYS.bankChange * DAY_MS)}
  `;
  let any = false;
  for (const { id, creatorId, lost } of waiting) {
    const done = await sql.begin(async (tx) => {
      await tx`SELECT 1 FROM creators WHERE id = ${creatorId} FOR UPDATE`;
      // Opened, or replaced by others, while this waited.
      const newest = await newestProfile(tx, creatorId);
      if (newest?.id !== id || newest.verifiedAt) return false;
      const entity = `creator:${creatorId}`;
      if (lost) {
        const hold = { reason: 'details_check', actor: ACTOR, now } as const;
        if (!(await placeHold(tx, { creatorId }, hold))) return false;
        const item = payeeHoldItem(creatorId, 'details_check', { unreached: true });
        await openQueueItem(tx, { kind: 'payee_hold', ...item, now });
        const after = { version: newest.version, reason: 'our email did not arrive' };
        await writeAudit(tx, { actor: ACTOR, action: 'payout_profile.hold', entity, after }, now);
        return true;
      }
      await tx`UPDATE payout_profiles SET verified_at = ${now} WHERE id = ${id}`;
      const after = { version: newest.version, days: NOTICE_DAYS.bankChange };
      await writeAudit(tx, { actor: ACTOR, action: 'payout_profile.count', entity, after }, now);
      return true;
    });
    any ||= done;
  }
  return any;
}

/**
 * A founder holds a streamer's payouts from their page in the console, because it is not clear whose
 * their bank details are (16.10): the streamer has told us that a change was not theirs, or something
 * else looks wrong. It ends as any such hold does, by its item in the queue.
 */
export const holdPayouts = (
  sql: postgres.Sql,
  change: Omit<AccountChange, 'requestId'>,
): Promise<void> =>
  changeAccount(sql, change, HOLD_ACTION, async (tx) => {
    const { creatorId, founderId, now } = change;
    const hold = { reason: 'details_check', actor: founderActor(founderId), now } as const;
    if (!(await placeHold(tx, { creatorId }, hold))) throw new AccountChangeError('held_already');
    await openQueueItem(tx, { kind: 'payee_hold', ...payeeHoldItem(creatorId, hold.reason), now });
    return { before: null, after: { held: hold.reason }, result: undefined };
  });

/** Tells whoever a founder holds from the queue, once a hold (27.3): a decision there sends nothing. */
export async function tellHeldPayees(
  sql: postgres.Sql,
  queue: TransactionalQueue,
  input: {
    /** `unreached`: our email with the link to their first bank details did not arrive. */
    notice: (hold: { reason: PayeeHoldReason; since: Date; unreached: boolean }) => NoticeText;
    requestId: string;
    now: Date;
  },
): Promise<number> {
  const { notice, requestId, now } = input;
  const holds = await sql<
    {
      id: string;
      creatorId: string;
      reason: PayeeHoldReason;
      since: Date;
      unreached: boolean;
    }[]
  >`
    SELECT h.id, h.creator_id AS "creatorId", h.reason, h.created_at AS since, EXISTS (
      SELECT FROM founder_queue_items q
      WHERE q.kind = 'payee_hold' AND q.status = 'open'
        AND q.subject = h.reason || ':' || h.creator_id AND q.evidence->>'unreached' = 'true'
    ) AS unreached
    FROM (
      SELECT DISTINCT ON (creator_id, reason) id, creator_id, reason, action, created_at
      FROM hold_events
      WHERE reason IN ${sql(PAYEE_HOLDS)} AND creator_id IS NOT NULL AND order_id IS NULL
      ORDER BY creator_id, reason, created_at DESC, id DESC
    ) AS h
    WHERE h.action = 'place' AND NOT EXISTS (
      SELECT FROM account_notices n WHERE n.creator_id = h.creator_id AND n.key = 'hold:' || h.id
    )
  `;
  let told = 0;
  for (const { id, creatorId, ...hold } of holds) {
    const { told: new_ } = await sql.begin((tx) =>
      tellCreator(tx, queue, {
        ...{ creatorId, notice: notice(hold), key: `hold:${id}`, requestId, now },
      }),
    );
    if (new_) told += 1;
  }
  return told;
}
