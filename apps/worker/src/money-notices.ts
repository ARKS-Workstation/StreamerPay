import { terms } from '@sp/config';
import {
  BANK_DETAILS_TEMPLATE_ID,
  bankDetailsKey,
  creatorMail,
  FIRST_SALE_CLEARED_TEMPLATE_ID,
  firstClearedSale,
  firstSaleClearedKey,
  inviteCode,
  isCreatorLive,
  moneyToNowhere,
  payoutProgress,
  queueMessage,
  savedTimeZone,
  shownBalances,
  untoldFirstSales,
  withoutBankDetails,
  type ToTell,
  type TransactionalQueue,
} from '@sp/db';
import {
  invitePath,
  inviteTexts,
  NUDGE_WAIT_HOURS,
  PAYOUT_DETAILS_PATH,
  payoutBar,
  switchIsOn,
  type PayoutProgress,
} from '@sp/domain';
import {
  BANK_DETAILS_SUBJECT,
  BankDetailsEmail,
  emailDates,
  FirstSaleClearedEmail,
  firstSaleClearedSubject,
  renderEmail,
  type PayoutBarProps,
} from '@sp/emails';
import type postgres from 'postgres';
import { createElement } from 'react';

import { defineJob } from './jobs';
import { RenderRefused, type MessageTemplate } from './messages';

/**
 * What a streamer hears of their money by email besides "Paid $X" (plan 11.4, 12.7; Creator Terms
 * 26.1 (a)): that their first sale has cleared, and that we need their bank details, once there is
 * money for them and nowhere to send it. Each comes once, and has its figures from the ledger as it
 * is when it goes.
 */

export interface MoneyNoticeDeps {
  sql: postgres.Sql;
  /** Takes the send job, in the transaction that queues the message. */
  queue: TransactionalQueue;
  clock?: () => Date;
}

/** What a run did. */
export interface MoneyNoticeRun {
  firstSales: number;
  bankDetails: number;
  /** Of the streamers who could not be told. They are tried again, and stopped nobody else. */
  failures: unknown[];
}

const HOUR = 3_600_000;

/**
 * Whether it waits for the end of a stream: an amount that pops up on their screen is on the air with
 * it. A channel that is on day and night hears of it after a day.
 */
const waitsForStream = async (
  tx: postgres.TransactionSql,
  { creatorId, since }: ToTell,
  now: Date,
): Promise<boolean> =>
  now.getTime() - since.getTime() < NUDGE_WAIT_HOURS * HOUR &&
  (await isCreatorLive(tx, creatorId, now));

export async function tellOfMoney(
  { sql, queue, clock = () => new Date() }: MoneyNoticeDeps,
  requestId: string,
): Promise<MoneyNoticeRun> {
  const now = clock();
  const run: MoneyNoticeRun = { firstSales: 0, bankDetails: 0, failures: [] };
  const notices = [
    {
      name: 'firstSales',
      who: await untoldFirstSales(sql, now),
      says: firstClearedSale,
      templateId: FIRST_SALE_CLEARED_TEMPLATE_ID,
      key: firstSaleClearedKey,
    },
    {
      name: 'bankDetails',
      who: await withoutBankDetails(sql),
      says: moneyToNowhere,
      templateId: BANK_DETAILS_TEMPLATE_ID,
      key: bankDetailsKey,
    },
  ] as const;
  for (const { name, who, says, templateId, key } of notices) {
    for (const one of who) {
      const { creatorId } = one;
      try {
        const told = await sql.begin(async (tx) => {
          // The streamer before anything of theirs, as everywhere. Whoever closes or suspends the
          // account at the same moment is waited for.
          const [to] = await tx<{ email: string | null }[]>`
            SELECT u.email FROM creators c JOIN users u ON u.id = c.user_id
            WHERE c.id = ${creatorId} AND c.status IN ('active', 'paused')
            FOR NO KEY UPDATE OF c
          `;
          if (!to?.email || (await waitsForStream(tx, one, now))) return false;
          if (!(await says(tx, { creatorId, now }))) return false;
          const { queued } = await queueMessage(tx, queue, {
            ...{ kind: 'payout_notice', recipient: to.email, creatorId, templateId },
            ...{ idempotencyKey: key(creatorId), requestId, now },
          });
          return queued;
        });
        if (told) run[name] += 1;
      } catch (error) {
        run.failures.push(error);
      }
    }
  }
  return run;
}

export const moneyNoticesJob = (deps: MoneyNoticeDeps) =>
  defineJob<Record<string, never>>({
    name: 'money-notices',
    cron: '4-59/10 * * * *',
    retryLimit: 0,
    retryDelaySeconds: 1,
    expireInSeconds: 540,
    handler: async (_payload, { requestId, log }) => {
      const { failures, ...told } = await tellOfMoney(deps, requestId);
      // Numbers only: never whom, or of how much.
      if (told.firstSales + told.bankDetails > 0) log.info(told, 'told streamers of their money');
      if (failures.length > 0) {
        throw new AggregateError(failures, `${failures.length} streamers could not be told`);
      }
    },
  });

/** The payout bar of an email to a streamer, as their dashboard has it at that moment. */
const barOf = async (
  sql: postgres.TransactionSql,
  creatorId: string,
  progress: PayoutProgress,
): Promise<PayoutBarProps> => ({
  ...payoutBar(progress, emailDates(await savedTimeZone(sql, creatorId))),
  clearedCents: progress.clearedCents,
  pendingCents: progress.pendingCents,
  minimumCents: progress.minimumCents,
});

/**
 * "First sale cleared", which is also a moment to ask them to invite somebody (T49), unless they want
 * no tips from us (Creator Terms 26.3) or have paused them.
 */
export const firstSaleClearedTemplate: MessageTemplate = {
  kind: 'payout_notice',
  render: async (message, { sql, company, origin, now }) => {
    const { creatorId } = message;
    if (!creatorId) throw new RenderRefused('it is to no streamer');
    const sale = await firstClearedSale(sql, { creatorId, now });
    if (!sale) return null;
    const shown = await shownBalances(sql, creatorId, now);
    const progress = await payoutProgress(sql, { creatorId, now, shown });
    const mail = await creatorMail(sql, creatorId, now);
    const asks = switchIsOn('nudges', mail) && mail.pausedUntil === null;
    const code = asks ? await inviteCode(sql, creatorId, message.createdAt) : null;
    const email = createElement(FirstSaleClearedEmail, {
      ...{ company, origin, sale, bar: await barOf(sql, creatorId, progress) },
      dashboardUrl: `${origin}/dashboard/money`,
      invite: code ? inviteTexts(`${origin}${invitePath(code)}`, terms) : null,
    });
    return { subject: firstSaleClearedSubject(sale), ...(await renderEmail(email)) };
  },
};

/** "Bank details needed": a link to the page that asks for them, never a form or a question here. */
export const bankDetailsTemplate: MessageTemplate = {
  kind: 'payout_notice',
  render: async (message, { sql, company, origin, now }) => {
    const { creatorId } = message;
    if (!creatorId) throw new RenderRefused('it is to no streamer');
    const progress = await moneyToNowhere(sql, { creatorId, now });
    if (!progress) return null;
    const email = createElement(BankDetailsEmail, {
      ...{ company, origin, bar: await barOf(sql, creatorId, progress) },
      money: { clearedCents: progress.clearedCents, pendingCents: progress.pendingCents },
      detailsUrl: `${origin}${PAYOUT_DETAILS_PATH}`,
    });
    return { subject: BANK_DETAILS_SUBJECT, ...(await renderEmail(email)) };
  },
};
