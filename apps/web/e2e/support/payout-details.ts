import { decideQueueItem, PAYOUT_DETAILS_TEMPLATE_ID, savePayoutDetails } from '@sp/db';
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

/** Details that they gave before, and that a founder has checked. */
export const detailsOf = (
  creator: Pick<Earner, 'creatorId'>,
  iban = 'SE45 5000 0000 0583 9825 7466',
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
    if (saved !== 'saved' && saved !== 'link_sent') throw new Error(saved);
  });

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

/** A founder finds their name on no list. */
export const clearPayee = ({ creatorId }: Pick<Earner, 'creatorId'>) =>
  withAdmin(async (sql) => {
    const [item] = await sql<{ id: string }[]>`
      SELECT q.id FROM founder_queue_items q
      JOIN payout_profiles p ON q.subject = 'payout_profile:' || p.id
      WHERE q.kind = 'payee_check' AND q.status = 'open' AND p.creator_id = ${creatorId}
    `;
    await decideQueueItem(sql, item?.id ?? '', {
      ...{ founderId: e2eState().founderUserId, decision: 'clear' },
    });
  });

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
  await detailsOf(creator).catch(() => undefined);
  await detailsOf(creator, 'DE89 3704 0044 0532 0130 00');
  return (await detailsLink(creator)) ?? '';
}
