import {
  approvedSequenceVariants,
  countDuePlaytestMails,
  duePlaytestMails,
  notePlaytestMail,
  PLAYTEST_INVITE_STEP,
  PLAYTEST_TEMPLATE_IDS,
  playtestMail,
  queueMessage,
  SEQUENCE_PROBE_MINUTES,
  SEQUENCE_STEP_ATTEMPTS,
  sequenceStepGate,
  sequenceVariant,
  type Alerter,
  type PlaytestMail,
  type PlaytestNews,
  type QueuedMessage,
  type TransactionalQueue,
} from '@sp/db';
import { LIBRARY_PATH } from '@sp/domain';
import {
  emailPictureUrl,
  LaunchEmail,
  launchEmail,
  playtestInviteWords,
  playtestMovedWords,
  playtestOverWords,
  playtestSlots,
  renderEmail,
  wordingProblems,
  type LaunchWords,
} from '@sp/emails';
import type postgres from 'postgres';
import { createElement } from 'react';

import { defineJob } from './jobs';
import {
  RenderRefused,
  type MessageTemplate,
  type MessageTemplates,
  type RenderContext,
} from './messages';
import { leastUsed, usableVariants } from './sequence';

/**
 * Telling creators of a playtest (plan T36, Game Licence 10.6), once a founder has us do it. Every
 * minute this job queues what they have not heard yet: the invitation, a new end, or that it is over
 * before the day they were told (`duePlaytestMails`). It is no nudge (Creator Terms 26.3 (d)), so the
 * 14 days do not hold it. A switch turned off, a pause and a bounce do, and it waits for a stream to
 * end: the send job sees to both. Like the emails to leads it leaves from the lead-mail subdomain, so
 * the `lead_waves` switch holds it too.
 */

/** Emails queued of each kind in a run. */
export const PLAYTEST_MAIL_BATCH = 100;

/** The alert while creators wait for an invitation that has no approved wording (plan 3.8). */
export const PLAYTEST_WAITING_ALERT = 'playtest_invitations_waiting';

export interface PlaytestMailDeps {
  sql: postgres.Sql;
  /** Takes the send job, in the transaction that queues the message. */
  queue: TransactionalQueue;
  alerter: Alerter;
  clock?: () => Date;
  batch?: number;
}

export interface PlaytestMailRun {
  /** The `lead_waves` switch is off: nothing was queued. */
  paused: boolean;
  queued: Record<PlaytestNews, number>;
  /** Creators who are due an invitation that nobody has approved a wording for. */
  waiting: number;
}

export async function runPlaytestMail(
  { sql, queue, alerter, clock = () => new Date(), batch = PLAYTEST_MAIL_BATCH }: PlaytestMailDeps,
  requestId: string,
): Promise<PlaytestMailRun> {
  const input = { now: clock(), maxAttempts: SEQUENCE_STEP_ATTEMPTS };
  const run = await sql.begin(async (tx): Promise<PlaytestMailRun> => {
    const queued = { over: 0, moved: 0, invite: 0 };
    let waiting = 0;
    const [waves] = await tx<{ is_on: boolean }[]>`
      SELECT is_on FROM runtime_switches WHERE name = 'lead_waves'
    `;
    if (!waves?.is_on) return { paused: true, queued, waiting };
    for (const news of ['over', 'moved', 'invite'] as const) {
      const templateId = PLAYTEST_TEMPLATE_IDS[news];
      let variantId: string | null = null;
      if (news === 'invite') {
        const approved = await approvedSequenceVariants(tx, [PLAYTEST_INVITE_STEP]);
        const wording = leastUsed(
          usableVariants(approved, playtestSlots(PLAYTEST_INVITE_STEP))
            .filter(({ needs }) => needs === 'nothing')
            .map(({ variant }) => variant),
        );
        if (!wording) {
          waiting = await countDuePlaytestMails(tx, news, input);
          continue;
        }
        variantId = wording.id;
      }
      const { room } = await sequenceStepGate(tx, templateId, {
        ...{ now: input.now, probeMinutes: SEQUENCE_PROBE_MINUTES, batch },
      });
      if (room === 0) continue;
      for (const mail of await duePlaytestMails(tx, news, { ...input, limit: room })) {
        const { id: messageId } = await queueMessage(tx, queue, {
          kind: 'playtest_invite',
          recipient: mail.email,
          ...{ templateId, variantId, requestId, creatorId: mail.creatorId },
          // Each email about a copy has the next number, so a second look makes no second email.
          idempotencyKey: `playtest:${mail.copyId}:${mail.before + 1}`,
          now: input.now,
        });
        await notePlaytestMail(tx, { messageId, ...mail });
        queued[news] += 1;
      }
    }
    return { paused: false, queued, waiting };
  });
  if (run.paused) return run;
  if (run.waiting > 0) {
    await alerter.raise({
      key: PLAYTEST_WAITING_ALERT,
      title: 'Creators are due a playtest invitation, but no wording of it is approved',
      detail: {
        creators: run.waiting,
        fix: 'Approve a wording of the invitation in the console, under Messages.',
      },
    });
  } else {
    await alerter.clear(PLAYTEST_WAITING_ALERT);
  }
  return run;
}

export const playtestMailJob = (deps: PlaytestMailDeps) =>
  defineJob<Record<string, never>>({
    name: 'playtest-mail',
    cron: '* * * * *',
    retryLimit: 0,
    retryDelaySeconds: 1,
    expireInSeconds: 50,
    handler: async (_payload, { requestId, log }) => {
      // Counts only: never an address.
      log.info(await runPlaytestMail(deps, requestId), 'playtest mail');
    },
  });

/** The three templates; `assetsOrigin` is where the games' pictures are, null shows none. */
export function playtestTemplates(assetsOrigin: string | null): MessageTemplates {
  /** An email that holds while the playtest is in `state`, and that says `words`. */
  const template = (
    state: NonNullable<PlaytestMail['state']>,
    words: (
      mail: PlaytestMail,
      moment: { now: Date; libraryUrl: string },
      message: QueuedMessage,
      sql: postgres.TransactionSql,
    ) => LaunchWords | Promise<LaunchWords>,
  ): MessageTemplate => ({
    kind: 'playtest_invite',
    render: async (message: QueuedMessage, context: RenderContext) => {
      const { sql, origin, ourHosts, now } = context;
      const mail = await playtestMail(sql, message.id, now);
      if (!mail) throw new RenderRefused('it is about no playtest');
      if (mail.state !== state) return null;
      // The year is left out by the day it was queued, so that a retry says the same.
      const moment = { now: message.createdAt, libraryUrl: `${origin}${LIBRARY_PATH}` };
      const said = await words(mail, moment, message, sql);
      const problems = wordingProblems(said, { origin, ourHosts });
      if (problems.length > 0) {
        throw new RenderRefused(`it breaks the rules for drafts (${problems.join(', ')})`);
      }
      const { game, keyArt: art } = mail;
      const url = art && assetsOrigin && emailPictureUrl(origin, `${assetsOrigin}/${art.file}`);
      const email = launchEmail(
        said,
        { game, keyArt: url ? { url, alt: art.alt } : null },
        context,
      );
      return {
        subject: email.subject,
        ...(await renderEmail(createElement(LaunchEmail, email))),
      };
    },
  });
  return {
    [PLAYTEST_TEMPLATE_IDS.invite]: template('runs', async (mail, moment, { variantId }, sql) => {
      const wording = variantId ? await sequenceVariant(sql, variantId) : null;
      if (
        wording?.step !== PLAYTEST_INVITE_STEP ||
        wording.status === 'draft' ||
        wording.preheader === null
      ) {
        throw new RenderRefused(`variant ${variantId} was never approved for an invitation`);
      }
      const { subject, preheader, body } = wording;
      return playtestInviteWords({ subject, preheader, body }, mail, moment);
    }),
    [PLAYTEST_TEMPLATE_IDS.moved]: template('runs', ({ toldEnd, ...mail }, moment) => {
      if (!toldEnd) throw new RenderRefused('they were told no other end');
      return playtestMovedWords({ ...mail, toldEnd }, moment);
    }),
    [PLAYTEST_TEMPLATE_IDS.over]: template('over', (mail, moment) =>
      playtestOverWords(mail, moment),
    ),
  };
}
