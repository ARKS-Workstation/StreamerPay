import {
  caseStep,
  isUuid,
  type AccountCase,
  type AnnouncedClosing,
  type CaseOutcome,
  type NoticeDelivery,
  type ReviewWait,
  type SuspensionReason,
} from '@sp/domain';
import type postgres from 'postgres';

import { noticeDeliveries } from './notices';

/**
 * The cases about streamers' accounts as they are stored (migration 0103). What founders do about
 * them is in `account-cases.ts`, and what follows from their days in `account-cases.ts` in
 * @sp/domain.
 */

type Sql = postgres.Sql | postgres.TransactionSql;
type Fragment = postgres.PendingQuery<postgres.Row[]>;

export interface CreatorCase extends AccountCase {
  id: string;
  creatorId: string;
  /** Who suspended the account, while they are a founder: somebody else looks at an objection (28.2). */
  suspendedBy: { id: string; email: string | null } | null;
}

interface CaseRow {
  id: string;
  creatorId: string;
  openedAt: Date;
  problem: string | null;
  warningId: string | null;
  suspendedAt: Date | null;
  suspendedBy: string | null;
  suspenderEmail: string | null;
  suspendedFor: SuspensionReason | null;
  facts: string | null;
  factsWithheld: boolean;
  waitingFor: ReviewWait | null;
  toldAt: Date | null;
  reviewedAt: Date | null;
  finding: string | null;
  closingFor: AnnouncedClosing | null;
  closingId: string | null;
  lookedAt: Date;
  endedAt: Date | null;
  outcome: CaseOutcome | null;
}

/** The cases `k` that `where` names, the newest first, with how their notices arrived. */
export async function readCases(sql: Sql, where: Fragment): Promise<CreatorCase[]> {
  const rows = await sql<CaseRow[]>`
    SELECT k.id, k.creator_id AS "creatorId", k.opened_at AS "openedAt", k.problem,
           k.warning_id AS "warningId", k.suspended_at AS "suspendedAt",
           k.suspended_by AS "suspendedBy", u.email AS "suspenderEmail",
           k.suspended_for AS "suspendedFor", k.facts, k.facts_withheld AS "factsWithheld",
           k.waiting_for AS "waitingFor", k.told_at AS "toldAt", k.reviewed_at AS "reviewedAt",
           k.finding, k.closing_for AS "closingFor", k.closing_id AS "closingId", k.looked_at AS "lookedAt",
           k.ended_at AS "endedAt", k.outcome
    FROM account_cases k
    LEFT JOIN users u ON u.id = k.suspended_by AND u.deleted_at IS NULL
    WHERE ${where} ORDER BY k.opened_at DESC, k.id DESC
  `;
  const notices = rows.flatMap(({ warningId, closingId }) => [warningId, closingId]);
  const deliveries = await noticeDeliveries(
    sql,
    notices.filter((id) => id !== null),
  );
  const arrived = (id: string): NoticeDelivery => {
    const delivery = deliveries.get(id);
    if (!delivery) throw new Error('a case names a notice that is not there');
    return delivery;
  };
  return rows.map((row) => ({
    id: row.id,
    creatorId: row.creatorId,
    openedAt: row.openedAt,
    warning:
      row.problem !== null && row.warningId !== null
        ? { problem: row.problem, delivery: arrived(row.warningId) }
        : null,
    suspension:
      row.suspendedAt && row.suspendedFor && row.facts !== null
        ? {
            at: row.suspendedAt,
            reason: row.suspendedFor,
            facts: row.facts,
            withheld: row.factsWithheld,
            waits:
              row.waitingFor && row.toldAt ? { for: row.waitingFor, toldAt: row.toldAt } : null,
            reviewedAt: row.reviewedAt,
            finding: row.finding,
          }
        : null,
    suspendedBy: row.suspendedBy ? { id: row.suspendedBy, email: row.suspenderEmail } : null,
    closing:
      row.closingFor && row.closingId !== null
        ? { reason: row.closingFor, delivery: arrived(row.closingId) }
        : null,
    lookedAt: row.lookedAt,
    ended: row.endedAt && row.outcome ? { at: row.endedAt, outcome: row.outcome } : null,
  }));
}

/** Every case about somebody's account that we still keep, the newest first. */
export const creatorCases = (sql: Sql, creatorId: string): Promise<CreatorCase[]> =>
  readCases(sql, sql`k.creator_id = ${creatorId}`);

/** What the queue calls a case: once a week, and when its review has to be over. */
export const caseSubjects = (id: string) => ({
  look: `account_case:${id}`,
  deadline: `account_deadline:${id}`,
});

/** Records that a founder looked at an open case. */
export async function markCaseLooked(
  tx: postgres.TransactionSql,
  id: string,
  now: Date,
): Promise<void> {
  await tx`
    UPDATE account_cases SET looked_at = greatest(looked_at, ${now})
    WHERE id = ${id} AND ended_at IS NULL
  `;
}

/** A case for whoever opens its item in the queue; null once it is deleted. */
export async function caseForQueue(
  sql: Sql,
  id: string,
  now: Date,
): Promise<{
  creatorId: string;
  handle: string;
  /** What they were asked to fix, or what the suspension is based on. */
  about: string | null;
  step: ReturnType<typeof caseStep>;
} | null> {
  if (!isUuid(id)) return null;
  const [one] = await readCases(sql, sql`k.id = ${id}`);
  if (!one) return null;
  const [creator] = await sql<{ handle: string }[]>`
    SELECT handle FROM creators WHERE id = ${one.creatorId}
  `;
  return {
    creatorId: one.creatorId,
    handle: creator?.handle ?? '',
    about: one.suspension?.facts ?? one.warning?.problem ?? null,
    step: caseStep(one, now),
  };
}
