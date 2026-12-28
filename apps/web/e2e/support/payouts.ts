import {
  approveBatch,
  bankFileStore,
  byBankFile,
  draftPayouts,
  exportPayoutBatch,
  markPayoutFailed,
  markPayoutsPaid,
  payoutBatch,
  placeHold,
  takeBankFile,
  takeSalesBack,
  type PayoutBatch,
} from '@sp/db';
import { books, seedPayee, type PayeeToSeed, type Streamer } from '@sp/db/test-books';
import { generateKeyEntry, parseKeyring } from '@sp/domain';
import { payoutFailedNotice } from '@sp/emails';
import type { Sql } from 'postgres';

import { e2eState, withAdmin } from './db';
import { sealing } from './replies';
import { OUR_SITE } from './server-env';

/** Payout batches as the worker and the founders leave them, for the console's payouts page. */

const accounts = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'ACCOUNT_HASH_KEYS');
/** The jobs that a founder's change queues have no worker here. */
const queue = { send: async () => 'job' };

/** A streamer who can be paid: three old sales, of so many cents each, and checked bank details. */
export async function payee(
  sql: Sql,
  now: Date,
  { handle, cents = 1000n, ...details }: { handle?: string; cents?: bigint } & PayeeToSeed = {},
): Promise<Streamer> {
  const book = books(() => sql, now);
  const by = await book.streamer(undefined, handle);
  await book.enoughSales(by, cents);
  await seedPayee(sql, { sealing: sealing(), accounts }, by.creatorId, details);
  return by;
}

/**
 * Batches are of the whole company, so what stands in the tables goes first. Only that: emptied with
 * TRUNCATE, they would take the messages and notices of every check that runs beside this one along.
 */
export const withoutPayouts = () =>
  withAdmin((sql) =>
    sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`UPDATE messages SET payout_id = NULL WHERE payout_id IS NOT NULL`;
      for (const table of [
        ...['payout_items', 'payout_files', 'payouts', 'payout_batches', 'payout_profiles'],
      ]) {
        await tx`DELETE FROM ${tx(table)}`;
      }
    }),
  );

const batchOf = async (sql: Sql, batchId: string, now: Date): Promise<PayoutBatch> => {
  const batch = await payoutBatch(sql, batchId, now);
  if (!batch) throw new Error('no such batch');
  return batch;
};

/** The batch of the month of `now`, as the worker drafts it on its first working day. */
export async function draftBatch(sql: Sql, now: Date): Promise<PayoutBatch> {
  const drafted = await draftPayouts(sql, now);
  return batchOf(sql, drafted?.batchId ?? '', now);
}

/** The seeded founder approves a draft as it stands. */
export async function approve(sql: Sql, { id, digest }: PayoutBatch, now: Date): Promise<void> {
  const by = { founderId: e2eState().founderUserId, requestId: 'req_e2e', now };
  const result = await approveBatch(sql, queue, { batchId: id, digest, ...by });
  if (result !== 'approved') throw new Error(result);
}

/** What the worker does with an approved batch: its bank file. */
export async function handOver(sql: Sql, batchId: string, now: Date): Promise<PayoutBatch> {
  const clock = () => now;
  const provider = byBankFile(bankFileStore(sql, { sealing: sealing(), accounts }, clock));
  await exportPayoutBatch({ sql, sealing: sealing(), provider, clock }, batchId);
  return batchOf(sql, batchId, now);
}

/** A founder takes the bank file along, on another computer than the one that the check looks at. */
export async function takeFile(sql: Sql, batchId: string, now: Date): Promise<PayoutBatch> {
  const { fileTakenAt } = await batchOf(sql, batchId, now);
  const by = { batchId, founderId: e2eState().founderUserId, seen: { fileTakenAt }, now };
  const file = await takeBankFile(sql, sealing(), by);
  if (typeof file === 'string' || !('content' in file)) throw new Error(JSON.stringify(file));
  return batchOf(sql, batchId, now);
}

/** A founder finds that a sale in somebody's payout was paid with a stolen card, on the page of their sales. */
export async function takeSaleBack(sql: Sql, { creatorId }: Streamer, now: Date): Promise<void> {
  const [sold] = await sql<{ id: string }[]>`
    SELECT e.order_id AS id FROM payout_items i JOIN ledger_entries e ON e.id = i.ledger_entry_id
    WHERE e.account_id = ${creatorId} AND e.line = 'commission' LIMIT 1
  `;
  await takeSalesBack(sql, queue, {
    ...{ creatorId, founderId: e2eState().founderUserId, reason: 'The bank says so', now },
    ...{ orderIds: [sold?.id ?? ''], why: 'stolen_card', requestId: 'req_e2e' },
    notice: () => ({ kind: 'review', subject: 'About a sale', body: 'About a sale of yours.' }),
  });
}

/**
 * Two batches of 2025, and a streamer whose first payout waits for a founder: April's is out at the
 * bank, with one transfer confirmed and one that came back, and May's waits to be approved.
 */
export async function payoutMonths(sql: Sql): Promise<void> {
  const [there] = await sql`SELECT 1 FROM creators WHERE handle = 'noa_plays'`;
  if (there) return;
  const founderId = e2eState().founderUserId;
  const april = new Date('2025-04-01T06:00:00Z');
  await payee(sql, april, { handle: 'noa_plays', cents: 2100n, name: 'Noa Berg' });
  await payee(sql, april, { handle: 'kimono', name: 'Kim Aho', country: 'FI' });
  await payee(sql, april, { handle: 'sam_in_the_dark', cents: 1450n, name: 'Sam Tan' });
  const drafted = await draftBatch(sql, april);
  await approve(sql, drafted, april);
  await handOver(sql, drafted.id, april);
  const out = await takeFile(sql, drafted.id, april);
  const later = new Date('2025-04-03T09:00:00Z');
  const context = { queue, actor: `founder:${founderId}`, requestId: 'req_e2e', now: later };
  const of = (name: string) => out.payouts.find(({ handle }) => handle === name)?.id ?? '';
  await markPayoutsPaid(sql, context, {
    ...{ batchId: out.id, payoutId: of('noa_plays'), reference: 'SP-2025-04-0007' },
    seen: { transfers: 1, cents: 6300n },
  });
  await markPayoutFailed(sql, context, {
    ...{ payoutId: of('kimono'), failure: 'returned', feeCents: 1250n },
    ...{ reason: 'The bank has closed this account.', newDetails: true },
    seen: { status: 'exported', leftAt: april },
    notice: (payout) => payoutFailedNotice({ ...payout, origin: OUR_SITE }),
  });

  const may = new Date('2025-05-01T06:00:00Z');
  await payee(sql, may, { handle: 'ida_live', cents: 2200n, name: 'Ida Moreau', country: 'FR' });
  const held = await payee(sql, may, { handle: 'nightowl', cents: 900n, name: 'Jo Miller' });
  const book = books(() => sql, may);
  const few = await book.streamer(undefined, 'two_buyers');
  for (const daysAgo of [60, 61]) await book.sale(few, daysAgo, { cents: 1524n });
  await seedPayee(sql, { sealing: sealing(), accounts }, few.creatorId, { name: 'Lee Park' });
  await draftBatch(sql, may);
  // A founder looks into one of them since.
  await sql.begin((tx) =>
    placeHold(
      tx,
      { creatorId: held.creatorId },
      { reason: 'fraud_review', actor: `founder:${founderId}`, now: may },
    ),
  );
}
