import {
  dueFollowups,
  linksInRecap,
  makeStreamRecap,
  makeVideoRecaps,
  payoutProgress,
  queueRecaps,
  savedTimeZone,
  shownBalances,
  streamerRecaps,
  untoldRecaps,
  type Recap,
  type TransactionalQueue,
} from '@sp/db';
import { payoutBar, recapText, shownVideoTitle } from '@sp/domain';
import {
  emailDates,
  RecapEmail,
  recapSubject,
  renderEmail,
  type EmailDates,
  type RecapPart,
} from '@sp/emails';
import type postgres from 'postgres';
import { createElement } from 'react';

import { defineJob } from './jobs';
import { RenderRefused, type MessageTemplate } from './messages';

/**
 * Every five minutes: makes the recaps that are due (plan 9.10), of the streams that ended an hour
 * ago and of the videos we have found since, and tells their streamers by email, one message a day at
 * most. It reads what is written down and asks nobody else.
 */

/** Streams in one run. */
const LOT = 500;

export interface RecapDeps {
  sql: postgres.Sql;
  /** Takes the send job, in the transaction that queues the message. */
  queue: TransactionalQueue;
  clock?: () => Date;
}

/** What a run did. */
export interface RecapRun {
  streams: number;
  videos: number;
  /** Emails, each about every recap since the last one. */
  emails: number;
  /** Of what went wrong with one of them. It is still due, and stopped no other. */
  failures: unknown[];
}

export async function runRecaps(
  { sql, queue, clock = () => new Date() }: RecapDeps,
  requestId: string,
): Promise<RecapRun> {
  const now = clock();
  const run: RecapRun = { streams: 0, videos: 0, emails: 0, failures: [] };
  const each = async (ids: readonly string[], work: (id: string) => Promise<void>) => {
    for (const id of ids) {
      try {
        await work(id);
      } catch (error) {
        run.failures.push(error);
      }
    }
  };
  await each(await dueFollowups(sql, { kind: 'recap', now, limit: LOT }), async (streamId) => {
    if (await makeStreamRecap(sql, { streamId, now })) run.streams += 1;
  });
  run.videos = await makeVideoRecaps(sql, now);
  await each(await untoldRecaps(sql, now), async (creatorId) => {
    const outcome = await queueRecaps(sql, queue, { creatorId, requestId, now });
    if (outcome === 'queued') run.emails += 1;
  });
  return run;
}

export const recapJob = (deps: RecapDeps) =>
  defineJob<Record<string, never>>({
    name: 'recaps',
    cron: '*/5 * * * *',
    retryLimit: 0,
    retryDelaySeconds: 1,
    expireInSeconds: 280,
    handler: async (_payload, { requestId, log }) => {
      const { failures, ...made } = await runRecaps(deps, requestId);
      if (made.streams + made.videos + made.emails > 0) log.info(made, 'made recaps');
      if (failures.length > 0) {
        throw new AggregateError(failures, 'a recap could not be made');
      }
    },
  });

/** One recap in the words of its card on the dashboard. */
const partOf = (recap: Recap, dates: EmailDates): RecapPart => {
  const { platform, title, at, sales, cents, average } = recap;
  return {
    ...{ platform, sales, cents, average },
    name: shownVideoTitle(title) ?? dates.moment(at),
    ...recapText(recap),
  };
};

/**
 * The recap by email (T42): what the dashboard says of these streams and videos when it goes, how far
 * the streamer is to a payout, and the text for a link that no other email has. Nothing goes once
 * all of them are gone.
 */
export const recapTemplate: MessageTemplate = {
  kind: 'recap',
  render: async (message, { sql, company, origin, unsubscribeUrl, now }) => {
    const { creatorId, id: messageId } = message;
    if (!creatorId || !unsubscribeUrl) throw new RenderRefused('it is to no streamer');
    const recaps = await streamerRecaps(sql, { creatorId, now }, { messageId });
    if (recaps.length === 0) return null;
    const shown = await shownBalances(sql, creatorId, now);
    const progress = await payoutProgress(sql, { creatorId, now, shown });
    const { minimumCents, clearedCents, pendingCents } = progress;
    const dates = emailDates(await savedTimeZone(sql, creatorId));
    const parts = recaps.map((recap) => partOf(recap, dates));
    const links = await linksInRecap(sql, messageId, { creatorId, now, origin });
    const email = createElement(RecapEmail, {
      ...{ company, origin, unsubscribeUrl, recaps: parts },
      bar: {
        ...payoutBar(progress, dates),
        ...{ minimumCents, clearedCents, pendingCents },
      },
      links: links.map(({ platform, title, text }) => ({
        ...{ platform, text, title: shownVideoTitle(title) },
      })),
      dashboardUrl: `${origin}/dashboard`,
    });
    return { subject: recapSubject(parts), ...(await renderEmail(email)) };
  },
};
