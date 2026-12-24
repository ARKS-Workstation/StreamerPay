import type postgres from 'postgres';

/**
 * The daily look at each channel's latest uploads (plan 10.2, migration 0056), for what no notice
 * told us of. A channel is due again only once what was found has been put down, so a run that stops
 * anywhere loses nothing.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

const HOUR = 3_600_000;

export interface DuePoll {
  channelId: string;
  /** When its uploads were last looked through; null when they never were. */
  polledAt: Date | null;
}

/** The channels whose uploads are to be looked through by now, the longest due first. */
export async function dueUploadPolls(
  sql: Sql,
  { now, limit }: { now: Date; limit: number },
): Promise<DuePoll[]> {
  const due = await sql<DuePoll[]>`
    SELECT s.channel_id AS "channelId", s.polled_at AS "polledAt"
    FROM websub_subscriptions s JOIN creators c ON c.id = s.creator_id AND c.status <> 'closed'
    WHERE s.wanted AND s.next_poll_at <= ${now}
    ORDER BY s.next_poll_at, s.id
    LIMIT ${limit}
  `;
  return [...due];
}

/** The uploads of these channels were looked through at `at`: due again a day later. */
export async function recordUploadPolls(
  sql: Sql,
  { channelIds, at }: { channelIds: readonly string[]; at: Date },
): Promise<void> {
  await sql`
    UPDATE websub_subscriptions
    SET polled_at = ${at}, next_poll_at = ${new Date(at.getTime() + 24 * HOUR)}
    WHERE channel_id = ANY (${[...channelIds]}::text[]) AND wanted
  `;
}

/** YouTube did not answer about these channels at `at`: it is asked again in an hour. */
export async function delayUploadPolls(
  sql: Sql,
  { channelIds, at }: { channelIds: readonly string[]; at: Date },
): Promise<void> {
  await sql`
    UPDATE websub_subscriptions SET next_poll_at = ${new Date(at.getTime() + HOUR)}
    WHERE channel_id = ANY (${[...channelIds]}::text[]) AND wanted
  `;
}
