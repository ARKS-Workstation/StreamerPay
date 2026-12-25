import { holdPayouts, PAYOUT_DETAILS_TEMPLATE_ID, savePayoutDetails } from '@sp/db';
import { books, type Streamer } from '@sp/db/test-books';
import {
  bankDetailsSchema,
  generateKeyEntry,
  listScreener,
  parseKeyring,
  payoutDetailsLink,
} from '@sp/domain';

import type { E2eCreator } from './creator';
import { e2eState, withAdmin } from './db';
import { sealing } from './replies';

/** A streamer's bank details as the page, the emails and the founders leave them. */

const accounts = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'ACCOUNT_HASH_KEYS');
const queue = { send: async () => 'job' };

/** A streamer as these need them. */
type Earner = Pick<E2eCreator, 'userId' | 'creatorId' | 'code'>;

/** Somebody bought a game with their code, so many days ago. */
export const sellFor = (creator: Earner, daysAgo = 1) =>
  withAdmin((sql) => books(() => sql, new Date()).sale({ ...creator } as Streamer, daysAgo));

/**
 * A Swedish account of their own, which ends in 7466. One that several streamers had would bring a
 * founder to look, in the queue that other tests read.
 */
const ownIban = (creatorId: string): string => {
  const own = BigInt(`0x${creatorId.replaceAll('-', '').slice(-12)}`) % 10n ** 16n;
  const bban = `${String(own).padStart(16, '0')}7466`;
  return `SE${String(98n - (BigInt(`${bban}281400`) % 97n)).padStart(2, '0')}${bban}`;
};

/** Gives details as the form does: an email with a link is on its way. */
export const givesDetails = (
  creator: Pick<Earner, 'creatorId'>,
  iban = ownIban(creator.creatorId),
) =>
  withAdmin(async (sql) => {
    const saved = await savePayoutDetails(
      sql,
      queue,
      { keys: { sealing: sealing(), accounts }, screener: listScreener(['Nobody At All']) },
      {
        ...{ creatorId: creator.creatorId, name: 'Maya Lind', country: 'SE' },
        ...{ bank: bankDetailsSchema.parse({ kind: 'iban', iban }), requestId: 'req_e2e' },
        now: new Date(),
      },
    );
    if (saved !== 'first_link_sent' && saved !== 'link_sent') throw new Error(saved);
  });

/** Bank details that count, given a while ago: nothing holds the payouts for them any more. */
export async function detailsOf(creator: Pick<Earner, 'creatorId'>, iban?: string): Promise<void> {
  await givesDetails(creator, iban);
  await withAdmin(
    (sql) => sql`
      UPDATE payout_profiles SET verified_at = now() - interval '8 days'
      WHERE creator_id = ${creator.creatorId} AND verified_at IS NULL
    `,
  );
}

/** The link in the newest email about new details of theirs, or null if there is none. */
export const detailsLink = async ({
  creatorId,
}: Pick<Earner, 'creatorId'>): Promise<string | null> => {
  const [mail] = await withAdmin(
    (sql) => sql<{ id: string }[]>`
      SELECT id FROM messages
      WHERE creator_id = ${creatorId} AND template_id = ${PAYOUT_DETAILS_TEMPLATE_ID}
      ORDER BY created_at DESC LIMIT 1
    `,
  );
  if (!mail) return null;
  const token = payoutDetailsLink.token(sealing(), mail.id);
  return new URL(payoutDetailsLink.url('http://localhost', token)).pathname + `?t=${token}`;
};

/** A founder finds the name that they gave on no list. */
export const clearPayee = ({ creatorId }: Pick<Earner, 'creatorId'>) =>
  withAdmin(
    (sql) => sql`
      UPDATE payout_profiles SET sanctions_checked_at = now()
      WHERE creator_id = ${creatorId} AND sanctions_checked_at IS NULL
    `,
  );

/** A founder holds their payouts from their page in the console. */
export const holdPayee = ({ creatorId }: Pick<Earner, 'creatorId'>) =>
  withAdmin((sql) =>
    holdPayouts(sql, {
      ...{ creatorId, founderId: e2eState().founderUserId, now: new Date() },
      reason: 'They told us on their stream that somebody else was in their account',
    }),
  );

/** For the pictures: one sale for this creator, however often they are taken on one server. */
export async function earnedSomething(userId: string): Promise<Earner> {
  const [creator] = await withAdmin(
    (sql) => sql<(Earner & { earned: boolean })[]>`
      SELECT c.user_id AS "userId", c.id AS "creatorId", o.code, EXISTS (
        SELECT FROM ledger_entries e WHERE e.account_type = 'creator' AND e.account_id = c.id
      ) AS earned
      FROM creators c JOIN creator_codes o ON o.creator_id = c.id WHERE c.user_id = ${userId} LIMIT 1
    `,
  );
  if (!creator) throw new Error('no such creator');
  if (!creator.earned) await sellFor(creator);
  return creator;
}

/** Gives them a bank account that is checked, and another that waits for its link. Returns the link. */
export async function changesBank(creator: Earner): Promise<string> {
  await withAdmin(
    (sql) => sql`DELETE FROM payout_detail_changes WHERE creator_id = ${creator.creatorId}`,
  );
  // The same ones once more, from the picture before, are refused: they are there.
  await detailsOf(creator).catch(() => undefined);
  await givesDetails(creator, 'DE89 3704 0044 0532 0130 00');
  return (await detailsLink(creator)) ?? '';
}
