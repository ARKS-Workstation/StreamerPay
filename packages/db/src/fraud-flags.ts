import { OWN_PURCHASES_AGAIN, TYPED_FAR } from '@sp/config';
import type { NoticeText } from '@sp/domain';
import type postgres from 'postgres';

import { AccountChangeError, founderActor, type AccountChange } from './account-change';
import { writeAudit } from './audit';
import { ofItsOwner } from './codes';
import { CorrectionRefused } from './corrections';
import { foundFraud } from './creator-tiers';
import { openQueueItem, settleQueueItems } from './founder-queue';
import type { TransactionalQueue } from './messages';
import { tellCreator } from './notices';

/**
 * The signs of fraud that a founder looks at (plan 13, P28, T56; Creator Terms 27.1): a code that is
 * typed in far from its streamer's streams and videos, and a streamer who keeps buying with their own
 * code. Nothing changes by itself: a flag goes into the queue, and what a founder decides there has its
 * effect in `flag-decisions.ts`, or here if the streamer is told of it.
 */

type Sql = postgres.Sql | postgres.TransactionSql;
type Fragment = postgres.PendingQuery<postgres.Row[]>;

const DAY_MS = 86_400_000;
const daysAgo = (now: Date, days: number) => new Date(now.getTime() - days * DAY_MS);

/** The days that the rule about typed codes looks at, those that tell what is usual among them. */
const TYPED_DAYS = TYPED_FAR.days + 7 * TYPED_FAR.usualWeeks;

/** Of `orders o` with its code `k`: it was paid far from any stream or new video of its streamer's. */
const isFar = (sql: Sql): Fragment => sql`(
  o.streamer_live IS NOT TRUE
  AND NOT EXISTS (
    SELECT 1 FROM streams s WHERE s.creator_id = k.creator_id
      AND s.started_at <= o.paid_at + make_interval(hours => ${TYPED_FAR.hoursBeforeStream})
      AND (s.ended_at IS NULL
        OR s.ended_at >= o.paid_at - make_interval(hours => ${TYPED_FAR.hoursAfterStream}))
  )
  AND NOT EXISTS (
    SELECT 1 FROM videos v WHERE v.creator_id = k.creator_id AND v.published_at <= o.paid_at
      AND v.published_at > o.paid_at - make_interval(days => ${TYPED_FAR.daysAfterVideo})
  )
)`;

/** A code that is typed in far from anything its streamer shows, much more often than usual. */
interface TypedFar {
  codeId: string;
  code: string;
  /** Orders in the last days whose buyer typed the code, and those of them that came far off. */
  typed: number;
  far: number;
  /** How many came far off in all the weeks before that count, and how many weeks that is. */
  before: number;
  weeks: number;
}

/** Flags codes that are typed in as if they stood on a coupon site. Returns how many it flagged. */
export async function flagTypedCodes(sql: postgres.Sql, now: Date): Promise<number> {
  const { days, usualWeeks, atLeast, timesUsual, quietDays } = TYPED_FAR;
  const week = daysAgo(now, days);
  const found = await sql<TypedFar[]>`
    SELECT k.id AS "codeId", k.code, count(*) FILTER (WHERE o.paid_at > ${week})::int AS typed,
      count(*) FILTER (WHERE seen.far AND o.paid_at > ${week})::int AS far,
      count(*) FILTER (WHERE seen.far AND o.paid_at <= ${week})::int AS before,
      -- A code that is younger than that has fewer weeks to compare with, and one at least.
      least(${usualWeeks}, greatest(1, ceil(
        extract(epoch FROM ${week}::timestamptz - k.created_at) / (7 * 86400)
      )))::int AS weeks
    FROM orders o
    JOIN creator_codes k ON k.id = o.creator_code_id
    CROSS JOIN LATERAL (SELECT ${isFar(sql)} AS far) seen
    WHERE o.code_source = 'typed' AND o.attribution = 'credited' AND o.paid_at <= ${now}
      AND o.paid_at > ${daysAgo(now, TYPED_DAYS)}
      AND NOT EXISTS (
        SELECT 1 FROM founder_queue_items q
        WHERE q.kind = 'fraud_flag' AND q.subject = 'code:' || k.id::text
          AND (q.status = 'open' OR q.resolved_at > ${daysAgo(now, quietDays)})
      )
    GROUP BY k.id
    HAVING count(*) FILTER (WHERE seen.far AND o.paid_at > ${week}) >= ${atLeast}
    ORDER BY k.id
  `;
  let flagged = 0;
  for (const { codeId, code, typed, far, before, weeks } of found) {
    if (far * weeks <= timesUsual * before) continue;
    const { opened } = await openQueueItem(sql, {
      ...{ kind: 'fraud_flag', subject: `code:${codeId}`, now },
      evidence: {
        summary: `${code} is typed in far from any stream or video, as from a coupon site`,
        facts: [
          { label: 'Code', value: { code } },
          { label: `Typed in, last ${days} days`, value: { text: String(typed) } },
          { label: 'Far from a stream or video', value: { text: String(far) } },
          { label: 'In a usual week', value: { text: String(Math.round(before / weeks)) } },
        ],
      },
    });
    if (opened) flagged += 1;
  }
  return flagged;
}

/**
 * Flags streamers who bought with their own code again and again. Such an order earns them nothing
 * anyway; whoever does it on purpose may be trying what else works. After a founder has decided about
 * the streamer, only what they bought since then counts.
 */
export async function flagOwnPurchases(sql: postgres.Sql, now: Date): Promise<number> {
  const { atLeast, days } = OWN_PURCHASES_AGAIN;
  const found = await sql<{ creatorId: string; orders: number }[]>`
    SELECT k.creator_id AS "creatorId", count(*)::int AS orders
    FROM orders o JOIN creator_codes k ON k.id = o.creator_code_id
    WHERE o.attribution = 'self_purchase' AND ${ofItsOwner(sql)} AND o.paid_at <= ${now}
      AND o.paid_at > greatest(${daysAgo(now, days)}, (
        SELECT max(q.resolved_at) FROM founder_queue_items q
        WHERE q.kind = 'fraud_flag' AND q.subject = 'creator:' || k.creator_id::text
      ))
    GROUP BY k.creator_id HAVING count(*) >= ${atLeast} ORDER BY k.creator_id
  `;
  let flagged = 0;
  for (const { creatorId, orders } of found) {
    const { opened } = await openQueueItem(sql, {
      ...{ kind: 'fraud_flag', subject: `creator:${creatorId}`, now },
      evidence: {
        summary: 'Bought with their own code more than once',
        facts: [{ label: `Own purchases in ${days} days`, value: { text: String(orders) } }],
      },
    });
    if (opened) flagged += 1;
  }
  return flagged;
}

/** Empties `orders.streamer_live` where no rule looks at it any more. */
export async function forgetLiveMarks(sql: Sql, now: Date): Promise<number> {
  const emptied = await sql`
    UPDATE orders SET streamer_live = NULL
    WHERE streamer_live IS NOT NULL AND paid_at <= ${daysAgo(now, TYPED_DAYS)}
  `;
  return emptied.count;
}

/** What a streamer reads who moves to the limited tier. */
export interface FlagsToFollow {
  queue: TransactionalQueue;
  words: { limited: () => NoticeText };
  requestId: string;
  now: Date;
}

/**
 * Moves the streamers to the limited tier about whom a founder confirmed a sign of fraud (5.2, 9.2), and
 * tells them in the same transaction. Returns how many.
 */
export async function followFlags(
  sql: postgres.Sql,
  { queue, words, requestId, now }: FlagsToFollow,
): Promise<number> {
  const confirmed = (db: Sql) => db`
    c.tier = 'full' AND c.status <> 'closed' AND ${foundFraud(db)}
  `;
  const due = await sql<{ id: string }[]>`
    SELECT c.id FROM creators c WHERE ${confirmed(sql)} ORDER BY c.id
  `;
  let limited = 0;
  for (const { id } of due) {
    limited += await sql.begin(async (tx) => {
      const lowered = await tx`
        UPDATE creators c SET tier = 'limited' WHERE c.id = ${id} AND ${confirmed(tx)}
      `;
      if (lowered.count === 0) return 0;
      const notice = { notice: words.limited(), key: `tier:${now.getTime()}`, requestId, now };
      await tellCreator(tx, queue, { creatorId: id, ...notice });
      return 1;
    });
  }
  return limited;
}

/**
 * Takes back what a founder had confirmed about a streamer, since it was wrong (28.4): the way to the
 * full tier is open again, what is still held for it is let go, and they hear so. It goes on record as a
 * flag that was released. So a newer flag that is open, with holds of its own, is decided first.
 */
export function clearFlags(
  sql: postgres.Sql,
  queue: TransactionalQueue,
  change: AccountChange & { reason: string; notice: NoticeText },
): Promise<void> {
  const { creatorId, founderId, reason, notice, requestId, now } = change;
  return sql.begin(async (tx) => {
    const [flagged] = await tx`
      SELECT 1 FROM creators c WHERE c.id = ${creatorId} AND ${foundFraud(tx)}
    `;
    if (!flagged) throw new AccountChangeError('changed');
    const subject = `creator:${creatorId}`;
    const { opened } = await openQueueItem(tx, {
      ...{ kind: 'fraud_flag', subject, now },
      evidence: { summary: 'What we had confirmed about them was wrong', facts: [] },
    });
    if (!opened) throw new CorrectionRefused('Decide the open flag about them in the queue first.');
    const release = { kind: 'fraud_flag', subjects: [subject], decision: 'release' } as const;
    await settleQueueItems(tx, { ...release, founderId, now });
    const entry = { actor: founderActor(founderId), action: 'creator.clear_flags', reason };
    await writeAudit(tx, { ...entry, entity: subject }, now);
    await tellCreator(tx, queue, {
      ...{ creatorId, notice, requestId, now, key: `cleared:${now.getTime()}` },
    });
  });
}
