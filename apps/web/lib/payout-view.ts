import { PAYOUT_WATCH } from '@sp/config';
import type {
  BatchPayout,
  FirstPayoutToCheck,
  PayoutBatch,
  PayoutBatchStatus,
  PayoutBatchSummary,
} from '@sp/db';
import { addWorkingDays, batchName } from '@sp/domain';
import { formatDate, formatMoney, formatTime, type DateContext } from '@sp/ui/format';

import { countryName } from './countries';
import { consoleMoment } from './leads';
import { personPath } from './paths';

/**
 * A payout batch as its page shows it (plan 7.2, 14.2; design 7.2): in words and formatted amounts,
 * ready for the browser. Founders see whom each transfer goes to, never the account it goes to.
 */

const monthOf = new Intl.DateTimeFormat('en-US', {
  month: 'long',
  year: 'numeric',
  timeZone: 'UTC',
});
/** 'February 2027', of the batch of '2027-02-01'. */
export const batchMonth = (period: string): string =>
  monthOf.format(new Date(`${period}T00:00:00Z`));

export const PAYOUTS_PATH = '/console/payouts';
export const batchPath = (period: string): string => `${PAYOUTS_PATH}/${batchName(period)}`;

/** A step of the batch, in the words of design 7.2. */
export interface StepView {
  label: 'Draft' | 'Approved' | 'Exported' | 'Paid';
  state: 'done' | 'current' | 'next';
  /** When it was reached. */
  when: string | null;
}

/** What a founder should know of a payout before it goes. */
export interface PayoutFlag {
  says: string;
  /** To look into first; the others are only good to know. */
  serious: boolean;
}

export interface PayoutRow {
  id: string;
  handle: string;
  /** Their page in the console. */
  href: string;
  /** "Maya Lind, Sweden". */
  payee: string;
  sales: number;
  amount: string;
  cents: string;
  flags: PayoutFlag[];
  /** How it stands. One that failed is in the list of those. */
  status: 'included' | 'exported' | 'paid';
  /** When its transfer last left in a bank file, as its marks say it back to the server; null if never. */
  left: string | null;
  /** What became of it: "Paid Feb 3, SP-0031". */
  note: string | null;
}

export interface FailedRow {
  id: string;
  handle: string;
  href: string;
  amount: string;
  what: string;
  /** In the bank's words, or ours; the streamer reads them too. */
  reason: string;
  when: string;
  /**
   * What the mark that it did arrive says back to the server: when it was marked as failed, and the bank's
   * reference if we have one. Null for a transfer that never left us.
   */
  mark: { failedAt: string; reference: string | null } | null;
}

/** How it stands with the bank file of a batch (7.2 step 3). */
export interface FileView {
  state:
    /** There is none yet: the batch is a draft. Or none any more: our bank has the batch, or it is done. */
    | 'none'
    | 'being_made'
    /** Nothing came of it in a time in which the job has had all of its tries. */
    | 'overdue'
    /** `why` says what stands in the way. */
    | 'failed'
    /** It can be downloaded, `until` its hour is over. */
    | 'waiting'
    /** Somebody has it. */
    | 'taken'
    /** Nobody came for it. */
    | 'expired';
  why: string | null;
  until: string | null;
  /** The last download of one, whatever has happened since: another file could pay everybody twice. */
  taken: { at: string; by: string; when: string } | null;
  /** Whether one can be made for it (again). */
  again: boolean;
}

export interface BatchView {
  id: string;
  /** "2027-02", as the dialogs and the audit log call it. */
  name: string;
  month: string;
  status: PayoutBatchStatus;
  steps: StepView[];
  /** "Jan 4, 2027, 7:00 AM": it pays what had cleared by then. */
  preparedAt: string;
  /** The last day on which its money may leave our bank (Creator Terms 15.9). */
  leavesBy: string;
  approvedBy: string | null;
  file: FileView;
  /** What a founder approves with it. */
  digest: string;
  /** What it pays: whoever was taken out of it, or whose transfer failed, is not in these. */
  transfers: number;
  total: string;
  /** What our bank has not confirmed yet, and whether it can have been paid: once a file has left. */
  open: { transfers: number; cents: string; total: string; left: boolean };
  figures: { label: string; value: string; note?: string }[];
  /** How many payouts have something to look into first. */
  toLookAt: number;
  /** Of a draft: how many streamers can be paid by now and are not in it. */
  readySince: number;
  rows: PayoutRow[];
  failed: FailedRow[];
}

const HELD_FOR: Readonly<Record<NonNullable<BatchPayout['heldFor']>, string>> = {
  radar_elevated: 'a risky card',
  partial_refund: 'a partial refund',
  partial_dispute: 'a partial dispute',
  refund_pending: 'a refund on its way',
  stolen_card: 'a card that was probably stolen',
  fraud_review: 'a fraud review',
  dispute_rate: 'too many disputes',
  bank_change: 'new bank details',
  sanctions_match: 'a sanctions match',
  details_check: 'doubts about the bank details',
  tax_information: 'missing tax information',
  suspension: 'a suspension',
  referral_check: 'an inviter who may be the same person',
};

function flagsOf(payout: BatchPayout): PayoutFlag[] {
  const { heldFor, openItems, account, sentBeforeCents, sentBackCents, olderDetails } = payout;
  const flags: [says: string, serious: boolean, holds: boolean][] = [
    [`${formatMoney(sentBeforeCents)} of it went to the bank before`, true, sentBeforeCents !== 0n],
    [
      // One whose transfer has left may be at our bank, so there is nothing to press.
      `${payout.leftAt ? 'A' : 'Take out: a'} founder took back sales in it since`,
      true,
      payout.takenBack,
    ],
    ['These bank details didn’t work before', true, payout.failedDetails],
    [heldFor ? `On hold by now: ${HELD_FOR[heldFor]}` : '', true, heldFor !== null],
    [
      openItems === 1 ? '1 open item in the queue' : `${openItems} open items in the queue`,
      true,
      openItems > 0,
    ],
    ['Gave other bank details since: this goes to the earlier ones', true, olderDetails],
    ['Suspended', true, account === 'suspended'],
    [`${formatMoney(sentBackCents)} was marked as sent back before`, false, sentBackCents !== 0n],
    ['Account closed, the last payout', false, account === 'closed'],
    ['First payout', false, payout.first],
    ['Let go by hand', false, payout.byHand],
    ['New bank details', false, payout.newDetails],
  ];
  return flags.flatMap(([says, serious, holds]) => (holds ? [{ says, serious }] : []));
}

const STEPS = ['Draft', 'Approved', 'Exported', 'Paid'] as const;
/** The step that a batch stands at; one that is closed stands at none. */
const STANDS_AT = { draft: 0, approved: 1, exported: 2, closed: -1 } as const;

function stepsOf(batch: PayoutBatch, dates: DateContext): StepView[] {
  const at = STANDS_AT[batch.status];
  // One that paid nobody closes without these: everybody was taken out of it, or every transfer failed.
  const paid = batch.payouts.some(({ status }) => status === 'paid') ? batch.closedAt : null;
  const reached = [batch.cutoffAt, batch.approvedAt, batch.exportedAt, paid];
  return STEPS.map((label, index) => {
    const when = reached[index];
    return {
      label,
      state: index === at ? 'current' : when ? 'done' : 'next',
      when: when ? formatDate(when, dates) : null,
    };
  });
}

/** Longer than all tries of the job together: three runs of 5 minutes, and the waits between them. */
const MADE_WITHIN_MS = 20 * 60 * 1000;

function fileOf(batch: PayoutBatch, dates: DateContext, now: Date): FileView {
  const { status, exportAskedAt, exportError, fileUntil, fileTakenAt, exportable } = batch;
  const state = (): FileView['state'] => {
    if (status === 'draft' || status === 'closed') return 'none';
    if (exportError !== null) return 'failed';
    if (exportAskedAt) {
      return now.getTime() - exportAskedAt.getTime() > MADE_WITHIN_MS ? 'overdue' : 'being_made';
    }
    if (fileUntil) return 'waiting';
    if (!exportable) return 'none';
    return fileTakenAt ? 'taken' : 'expired';
  };
  return {
    state: state(),
    why: exportError,
    until: fileUntil && formatTime(fileUntil, dates),
    taken: fileTakenAt && {
      at: fileTakenAt.toISOString(),
      by: batch.fileTakenBy ?? 'A founder',
      when: consoleMoment(dates)(fileTakenAt),
    },
    again: exportable,
  };
}

const transfersOf = (count: number): string => (count === 1 ? '1 transfer' : `${count} transfers`);

const sum = (payouts: readonly BatchPayout[]): bigint =>
  payouts.reduce((cents, { amountCents }) => cents + amountCents, 0n);

function figuresOf(batch: PayoutBatch): BatchView['figures'] {
  const { status, payouts } = batch;
  const came = (label: string, of: readonly BatchPayout[]) => ({
    label,
    value: formatMoney(sum(of)),
    note: transfersOf(of.length),
  });
  const as = (what: BatchPayout['status']) => payouts.filter((payout) => payout.status === what);
  if (payouts.length === 0) return [];
  if (status === 'exported' || status === 'closed') {
    return [
      ...(status === 'exported' ? [came('Not confirmed yet', as('exported'))] : []),
      came('Paid', as('paid')),
      came('Failed', as('failed')),
    ];
  }
  // What the bank file will come to, for a founder to compare it with.
  const going = payouts.filter((payout) => payout.status !== 'failed');
  const [largest] = going;
  const counted = (label: string, of: (payout: BatchPayout) => boolean) => ({
    label,
    value: String(going.filter(of).length),
  });
  return [
    came('Total', going),
    ...(largest
      ? [{ label: 'Largest', value: formatMoney(largest.amountCents), note: largest.handle }]
      : []),
    counted('First payouts', ({ first }) => first),
    counted('New bank details', ({ newDetails }) => newDetails),
  ];
}

const rank = (flags: readonly PayoutFlag[]): number =>
  flags.some(({ serious }) => serious) ? 0 : flags.length > 0 ? 1 : 2;

/** A batch for its page: what to look into comes first, then the largest amounts. */
export function batchView(batch: PayoutBatch, dates: DateContext, now: Date): BatchView {
  const { payouts, period, status } = batch;
  const who = ({ creatorId, handle }: BatchPayout) => ({ handle, href: personPath(creatorId) });
  const rows = payouts
    .flatMap((payout): PayoutRow[] => {
      const { id, sales, amountCents, paidAt, bankReference, exportedAt, leftAt } = payout;
      if (payout.status === 'failed') return [];
      return [
        {
          ...who(payout),
          ...{ id, sales, status: payout.status, left: leftAt?.toISOString() ?? null },
          payee: `${payout.payee}, ${countryName(payout.country)}`,
          amount: formatMoney(amountCents),
          cents: amountCents.toString(),
          flags: flagsOf(payout),
          note: paidAt
            ? `Paid ${formatDate(paidAt, dates)}, ${bankReference ?? ''}`
            : leftAt
              ? 'Not confirmed yet'
              : exportedAt
                ? 'Not at our bank yet'
                : null,
        },
      ];
    })
    // `sort` keeps the order of equals: within each, the largest first.
    .sort((a, b) => rank(a.flags) - rank(b.flags));
  const open = payouts.filter((payout) => payout.status === 'exported');
  const going = payouts.filter((payout) => payout.status !== 'failed');
  return {
    ...{ id: batch.id, status, digest: batch.digest, approvedBy: batch.approvedBy },
    file: fileOf(batch, dates, now),
    name: batchName(period),
    month: batchMonth(period),
    steps: stepsOf(batch, dates),
    preparedAt: consoleMoment(dates)(batch.cutoffAt),
    leavesBy: formatDate(addWorkingDays(batch.cutoffAt, PAYOUT_WATCH.leavesWithinDays), {
      ...dates,
      timeZone: 'UTC',
    }),
    transfers: going.length,
    total: formatMoney(sum(going)),
    open: {
      ...{ transfers: open.length, cents: sum(open).toString(), total: formatMoney(sum(open)) },
      left: open.length > 0 && open.every(({ leftAt }) => leftAt !== null),
    },
    figures: figuresOf(batch),
    toLookAt: rows.filter(({ flags }) => rank(flags) === 0).length,
    readySince: batch.readySince,
    rows,
    failed: payouts.flatMap((payout): FailedRow[] =>
      payout.status === 'failed'
        ? [
            {
              ...who(payout),
              id: payout.id,
              amount: formatMoney(payout.amountCents),
              what:
                payout.failure === 'returned'
                  ? 'Sent back'
                  : payout.leftAt
                    ? 'Not sent'
                    : 'Taken out',
              reason: payout.failureReason ?? '',
              when: payout.failedAt ? formatDate(payout.failedAt, dates) : '',
              mark:
                payout.leftAt && payout.failedAt
                  ? { failedAt: payout.failedAt.toISOString(), reference: payout.bankReference }
                  : null,
            },
          ]
        : [],
    ),
  };
}

/** A batch in the list of earlier ones. */
export interface BatchRow {
  id: string;
  href: string;
  month: string;
  /** `nobody_paid`: it is done, and every payout in it was taken out or failed. */
  status: PayoutBatchStatus | 'nobody_paid';
  payouts: number;
  total: string;
  /** "2, $61.20", or "0". */
  failed: string;
  unconfirmed: number;
}

export const batchRow = (batch: PayoutBatchSummary): BatchRow => ({
  ...{ id: batch.id, payouts: batch.payouts },
  status:
    batch.status === 'closed' && batch.failed === batch.payouts ? 'nobody_paid' : batch.status,
  href: batchPath(batch.period),
  month: batchMonth(batch.period),
  total: formatMoney(batch.totalCents),
  failed: batch.failed === 0 ? '0' : `${batch.failed}, ${formatMoney(batch.failedCents)}`,
  unconfirmed: batch.unconfirmed,
});

/** A first payout that waits for a founder to look at its sales (Creator Terms 14.7). */
export interface FirstPayoutRow {
  creatorId: string;
  handle: string;
  href: string;
  buyers: number;
  amount: string;
}

export const firstPayoutRow = (payout: FirstPayoutToCheck): FirstPayoutRow => ({
  ...{ creatorId: payout.creatorId, handle: payout.handle, buyers: payout.buyers },
  href: personPath(payout.creatorId),
  amount: formatMoney(payout.amountCents),
});
