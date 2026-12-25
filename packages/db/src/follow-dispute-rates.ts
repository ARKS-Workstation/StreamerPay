import { DISPUTE_HOLD } from '@sp/config';
import type { NoticeText } from '@sp/domain';
import type postgres from 'postgres';

import { disputeRate, isDisputed, recentSale, tooManyDisputes } from './dispute-rate';
import { openQueueItem } from './founder-queue';
import { payoutHolds, placeHold, releaseHold } from './holds';
import type { TransactionalQueue } from './messages';
import { tellCreator } from './notices';

/**
 * The hold on the payouts of a streamer of whose sales too many are disputed (plan 13, P28, T55;
 * Creator Terms 27.2). It ends when the share is back where it may be, or when a founder's review
 * finds nothing wrong, whichever comes first.
 */

type Sql = postgres.Sql | postgres.TransactionSql;
type Fragment = postgres.PendingQuery<postgres.Row[]>;

const DAY_MS = 86_400_000;
/** What a founder decided in the queue is told by a job; after so long it is no news any more. */
const NEWS_MS = 7 * DAY_MS;
const ACTOR = 'system:dispute-rates';

/** What a streamer reads of it. */
export interface DisputeHoldWords {
  held: (hold: { since: Date }) => NoticeText;
  /** `still`: something else keeps their payouts back. */
  ended: (end: { by: 'rate' | 'review'; still: boolean }) => NoticeText;
}

export interface FollowedDisputeRates {
  held: number;
  released: number;
  failed: { creatorId: string; error: unknown }[];
}

interface Following {
  queue: TransactionalQueue;
  words: DisputeHoldWords;
  requestId: string;
  now: Date;
}

/**
 * Looks at every streamer whose share may be too high, or whose payouts are held for it: places the
 * hold and brings it to the founders, ends it, and tells the streamer of either. What there is to do
 * follows from what is on record, so it may run at any time, again, and twice at once.
 */
export async function followDisputeRates(
  sql: postgres.Sql,
  following: Following,
): Promise<FollowedDisputeRates> {
  const run: FollowedDisputeRates = { held: 0, released: 0, failed: [] };
  for (const { creatorId } of await toLookAt(sql, following.now)) {
    try {
      const change = await sql.begin((tx) => followRate(tx, creatorId, following));
      if (change) run[change] += 1;
    } catch (error) {
      run.failed.push({ creatorId, error });
    }
  }
  return run;
}

const toLookAt = (sql: postgres.Sql, now: Date) => sql<{ creatorId: string }[]>`
  SELECT k.creator_id AS "creatorId"
  FROM orders o JOIN creator_codes k ON k.id = o.creator_code_id
  WHERE ${recentSale(sql, now)} AND ${isDisputed(sql)}
  GROUP BY k.creator_id HAVING count(*) >= ${DISPUTE_HOLD.atLeast}
  UNION
  SELECT creator_id FROM (${lastEvents(sql)}) last
  WHERE action = 'place'
    OR (starts_with(actor, 'founder:') AND created_at > ${new Date(now.getTime() - NEWS_MS)})
  ORDER BY 1
`;

/** The last word about this hold, of each streamer or of one. */
const lastEvents = (sql: Sql, creatorId: string | null = null): Fragment => sql`
  SELECT DISTINCT ON (creator_id) id, creator_id, action, actor, created_at FROM hold_events
  WHERE reason = 'dispute_rate' AND (${creatorId}::uuid IS NULL OR creator_id = ${creatorId})
  ORDER BY creator_id, created_at DESC, id DESC
`;

async function followRate(
  tx: postgres.TransactionSql,
  creatorId: string,
  { queue, words, requestId, now }: Following,
): Promise<'held' | 'released' | null> {
  const [last] = await tx<{ id: string; action: string; actor: string; at: Date }[]>`
    SELECT id, action, actor, created_at AS at FROM (${lastEvents(tx, creatorId)}) last
  `;
  const byFounder = last?.action === 'release' && last.actor.startsWith('founder:');
  const tell = (key: string, notice: NoticeText) =>
    tellCreator(tx, queue, { creatorId, notice, key: `dispute_rate:${key}`, requestId, now });
  const ended = async (by: 'rate' | 'review') => {
    const held = await payoutHolds(tx, creatorId);
    return words.ended({ by, still: held.length > 0 });
  };

  const rate = await disputeRate(tx, { creatorId, now });
  if (last?.action === 'place') {
    if (tooManyDisputes(rate)) return null;
    const over = { reason: 'dispute_rate', actor: ACTOR, now } as const;
    if (!(await releaseHold(tx, { creatorId }, over))) return null;
    await tell(`over:${last.id}`, await ended('rate'));
    return 'released';
  }
  if (byFounder && now.getTime() - last.at.getTime() < NEWS_MS) {
    await tell(`over:${last.id}`, await ended('review'));
  }
  if (!tooManyDisputes(rate)) return null;
  // A review covers what was there when it ended: it takes as many new ones to begin another.
  const since = byFounder ? await disputeRate(tx, { creatorId, now, after: last.at }) : rate;
  if (since.disputed < DISPUTE_HOLD.atLeast) return null;
  await openQueueItem(tx, {
    ...{ kind: 'fraud_flag', subject: `creator:${creatorId}`, now },
    evidence: {
      summary: 'Many of this streamer’s sales are disputed, so their payouts are on hold',
      facts: [
        { label: `Sales in ${DISPUTE_HOLD.days} days`, value: { text: String(rate.sales) } },
        { label: 'Disputed', value: { text: String(rate.disputed) } },
      ],
    },
  });
  const hold = { reason: 'dispute_rate', actor: ACTOR, now } as const;
  if (!(await placeHold(tx, { creatorId }, hold))) return null;
  await tell(`held:${now.getTime()}`, words.held({ since: now }));
  return 'held';
}
