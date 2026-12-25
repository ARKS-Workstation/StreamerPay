import {
  approvedSequenceVariants,
  countDueLaunchMails,
  dueLaunchMails,
  LAUNCH_STEPS,
  LAUNCH_TEMPLATE_ID,
  launchMail,
  launchMailsLeft,
  queueMessage,
  SEQUENCE_PROBE_MINUTES,
  SEQUENCE_STEP_ATTEMPTS,
  sequenceStepGate,
  sequenceVariant,
  type Alerter,
  type SequenceVariant,
  type TransactionalQueue,
} from '@sp/db';
import { gamePath } from '@sp/domain';
import {
  emailPictureUrl,
  LaunchEmail,
  launchEmail,
  launchWords,
  newsSlots,
  renderEmail,
  wordingProblems,
} from '@sp/emails';
import type postgres from 'postgres';
import { createElement } from 'react';

import { defineJob } from './jobs';
import { RenderRefused, type MessageTemplate } from './messages';
import { leastUsed, usableVariants } from './sequence';

/**
 * The one email to everybody who asked to hear when a game launches (plan 9.5), once a founder has put
 * it on sale. Every minute this job queues some of those who have not heard, as many an hour as spread
 * the whole list over the hours that the founder chose (`launchMailsLeft`). Each has the code of the
 * streamer who brought them, or none. Like the emails to leads it leaves from the lead-mail subdomain,
 * so the `lead_waves` switch holds it, and a fault costs one batch (`sequenceStepGate`). The send job
 * asks once more whether they still want it, and this one's template whether there is still something
 * to say.
 */

/** Emails queued in a run, with a code and without one together. */
export const LAUNCH_MAIL_BATCH = 100;

/** The alert while people wait for the launch email and no wording of it is approved (plan 3.8). */
export const LAUNCH_WAITING_ALERT = 'launch_mails_waiting';

export interface LaunchMailDeps {
  sql: postgres.Sql;
  /** Takes the send job, in the transaction that queues the message. */
  queue: TransactionalQueue;
  alerter: Alerter;
  clock?: () => Date;
  batch?: number;
}

export interface LaunchMailRun {
  /** The `lead_waves` switch is off: nothing was queued. */
  paused: boolean;
  queued: number;
  /** People who are due the email, in a wording that nobody has approved. */
  waiting: number;
}

export async function runLaunchMail(
  { sql, queue, alerter, clock = () => new Date(), batch = LAUNCH_MAIL_BATCH }: LaunchMailDeps,
  requestId: string,
): Promise<LaunchMailRun> {
  const input = { now: clock(), maxAttempts: SEQUENCE_STEP_ATTEMPTS };
  const run = await sql.begin(async (tx): Promise<LaunchMailRun> => {
    const [waves] = await tx<{ is_on: boolean }[]>`
      SELECT is_on FROM runtime_switches WHERE name = 'lead_waves'
    `;
    if (!waves?.is_on) return { paused: true, queued: 0, waiting: 0 };
    const approved = await approvedSequenceVariants(tx, Object.values(LAUNCH_STEPS));
    const wordingOf = (step: string): SequenceVariant | null =>
      leastUsed(
        usableVariants(
          approved.filter((variant) => variant.step === step),
          newsSlots(step),
        )
          .filter(({ needs }) => needs === 'nothing')
          .map(({ variant }) => variant),
      );
    const withCode = wordingOf(LAUNCH_STEPS.withCode);
    const withoutCode = wordingOf(LAUNCH_STEPS.withoutCode);
    let waiting = 0;
    if (!withCode || !withoutCode) {
      const due = await countDueLaunchMails(tx, input);
      waiting = (withCode ? 0 : due.withCode) + (withoutCode ? 0 : due.withoutCode);
    }
    if (!withCode && !withoutCode) return { paused: false, queued: 0, waiting };

    const { room } = await sequenceStepGate(tx, LAUNCH_TEMPLATE_ID, {
      ...{ now: input.now, probeMinutes: SEQUENCE_PROBE_MINUTES, batch },
    });
    const limit = Math.min(room, await launchMailsLeft(tx, input.now));
    if (limit === 0) return { paused: false, queued: 0, waiting };
    const mails = await dueLaunchMails(tx, {
      ...{ ...input, limit },
      ...(withCode && withoutCode ? {} : { code: withCode !== null }),
    });
    for (const { signupId, email, code, before } of mails) {
      await queueMessage(tx, queue, {
        ...{ kind: 'launch', recipient: email, notifySignupId: signupId },
        ...{
          templateId: LAUNCH_TEMPLATE_ID,
          variantId: (code ? withCode : withoutCode)?.id ?? null,
        },
        // Each try for a sign-up has the next number, so a second look makes no second email.
        idempotencyKey: `launch:${signupId}:${before + 1}`,
        ...{ requestId, now: input.now },
      });
    }
    return { paused: false, queued: mails.length, waiting };
  });
  if (run.paused) return run;
  if (run.waiting > 0) {
    await alerter.raise({
      key: LAUNCH_WAITING_ALERT,
      title: 'People are due the launch email, but no wording of it is approved',
      detail: {
        people: run.waiting,
        fix: 'Approve a wording of the launch email in the console, under Messages: there is one with a streamer’s code and one without.',
      },
    });
  } else {
    await alerter.clear(LAUNCH_WAITING_ALERT);
  }
  return run;
}

export const launchMailJob = (deps: LaunchMailDeps) =>
  defineJob<Record<string, never>>({
    name: 'launch-mail',
    cron: '* * * * *',
    retryLimit: 0,
    retryDelaySeconds: 1,
    expireInSeconds: 50,
    handler: async (_payload, { requestId, log }) => {
      // Counts only: never an address.
      log.info(await runLaunchMail(deps, requestId), 'launch mail');
    },
  });

/** The email itself; `assetsOrigin` is where the games' pictures are, null shows none. */
export const launchTemplate = (assetsOrigin: string | null): MessageTemplate => ({
  kind: 'launch',
  render: async ({ id, variantId }, context) => {
    const { sql, origin, ourHosts } = context;
    const mail = await launchMail(sql, id);
    if (!mail) throw new RenderRefused('it is about no sign-up');
    if (!mail.stands) return null;
    const wording = variantId ? await sequenceVariant(sql, variantId) : null;
    const steps: readonly string[] = Object.values(LAUNCH_STEPS);
    if (
      !wording ||
      !steps.includes(wording.step) ||
      wording.status === 'draft' ||
      wording.preheader === null
    ) {
      throw new RenderRefused(`variant ${variantId} was never approved for a launch`);
    }
    const { game, keyArt: art, code } = mail;
    // Whether they get a code has changed since it was queued: the next look queues the right words.
    if ((wording.step === LAUNCH_STEPS.withCode) !== (code !== null)) return null;
    const { subject, preheader, body } = wording;
    const gameUrl = `${origin}${gamePath(game.slug, code ? { code } : undefined)}`;
    const news = { game: game.title, code };
    const words = launchWords({ subject, preheader, body }, news, gameUrl);
    const problems = wordingProblems(words, { origin, ourHosts });
    if (problems.length > 0) {
      throw new RenderRefused(`it breaks the rules for drafts (${problems.join(', ')})`);
    }
    const url = art && assetsOrigin && emailPictureUrl(origin, `${assetsOrigin}/${art.file}`);
    const about = { game: game.title, keyArt: url ? { url, alt: art.alt } : null };
    const email = launchEmail(words, about, context);
    return {
      subject: email.subject,
      ...(await renderEmail(createElement(LaunchEmail, email))),
    };
  },
});
