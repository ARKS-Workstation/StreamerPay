import { PAYOUT_WATCH } from '@sp/config';
import { addWorkingDays, batchName } from '@sp/domain';
import type postgres from 'postgres';

import type { Alert } from './alerts';
import { payeesToCheck } from './payee-record';
import type { PayoutBatchStatus } from './payout-batches';

/** The alerts about payouts, by how their keys begin: whoever raises them also clears them. */
export const PAYOUT_ALERTS = [
  'payout_draft:',
  'payout_payees:',
  'payout_export:',
  'payout_late:',
  'payout_unconfirmed:',
  'payout_many:',
] as const;

const DAY_MS = 86_400_000;

/**
 * What the founders have to know about the payout batches that are not done yet: one waits for their
 * approval, could not go out, has to leave our bank soon (Creator Terms 15.9), was not confirmed by it
 * (15.2), or pays more streamers than a founder can look after by hand (plan 7.5). Each is told once,
 * and is over when it no longer holds. A batch that pays nobody needs nobody, unless somebody is not in
 * the draft because their name still waits for a founder: that can be everybody, in the first month.
 */
export async function payoutAlerts(sql: postgres.Sql, now: Date): Promise<Alert[]> {
  const batches = await sql<
    {
      period: string;
      status: PayoutBatchStatus;
      cutoffAt: Date;
      exportedAt: Date | null;
      exportError: string | null;
      payouts: number;
      open: number;
    }[]
  >`
    SELECT b.period::text, b.status, b.cutoff_at AS "cutoffAt", b.exported_at AS "exportedAt",
      b.export_error AS "exportError", count(*)::int AS payouts,
      count(*) FILTER (WHERE p.status IN ('included', 'exported'))::int AS open
    FROM payout_batches b JOIN payouts p ON p.batch_id = b.id
    WHERE b.status <> 'closed' GROUP BY b.id ORDER BY b.period
  `;
  const [draft] = await sql<{ period: string }[]>`
    SELECT period::text FROM payout_batches WHERE status = 'draft'
  `;
  const unchecked = draft ? await payeesToCheck(sql) : 0;
  const forNames: Alert[] =
    draft && unchecked > 0
      ? [
          {
            key: `payout_payees:${batchName(draft.period)}`,
            title: `Payout batch ${batchName(draft.period)}: ${unchecked === 1 ? '1 streamer is' : `${unchecked} streamers are`} not in it until you have checked their name`,
            detail: { where: 'Queue', then: 'Refresh the draft once they are cleared.' },
          },
        ]
      : [];
  const about = batches.flatMap((batch): Alert[] => {
    const name = batchName(batch.period);
    const { leavesWithinDays, remindedDaysBefore, confirmedWithinDays, manyPayees } = PAYOUT_WATCH;
    const day = (days: number) => addWorkingDays(batch.cutoffAt, days).toISOString().slice(0, 10);
    const leavesBy = day(leavesWithinDays);
    const alerts: (Alert | false)[] = [
      batch.status === 'draft' && {
        key: `payout_draft:${name}`,
        title: `Payout batch ${name} is ready for you to approve`,
        detail: { streamers: batch.payouts, leavesOurBankBy: leavesBy },
      },
      batch.exportError !== null && {
        key: `payout_export:${name}`,
        title:
          batch.exportedAt === null
            ? `Payout batch ${name} could not be handed over`
            : `The bank file of payout batch ${name} could not be made again`,
        detail: { why: batch.exportError },
      },
      now.toISOString().slice(0, 10) >= day(leavesWithinDays - remindedDaysBefore) && {
        key: `payout_late:${name}`,
        title: `Payout batch ${name} has to leave our bank by ${leavesBy}`,
        detail: { notPaidYet: batch.open },
      },
      batch.exportedAt !== null &&
        now.getTime() - batch.exportedAt.getTime() >= confirmedWithinDays * DAY_MS && {
          key: `payout_unconfirmed:${name}`,
          title: `Payout batch ${name}: transfers not confirmed after ${confirmedWithinDays} days`,
          detail: { notConfirmed: batch.open, sentAt: batch.exportedAt.toISOString() },
        },
      batch.payouts >= manyPayees && {
        key: `payout_many:${name}`,
        title: `Payout batch ${name} pays ${batch.payouts} streamers: it is time for a payout company`,
        detail: { byHandWorksUpTo: 50 },
      },
    ];
    return alerts.filter((alert) => alert !== false);
  });
  return [...forNames, ...about];
}
