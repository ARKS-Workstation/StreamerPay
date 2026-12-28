import type { CompanyIdentity } from '@sp/config';
import {
  cancelMessage,
  leadMailRuns,
  leadSequenceStop,
  clearSendAttempts,
  isCreatorLive,
  lockMessage,
  markMessageSending,
  MESSAGE_SEND_JOB,
  MESSAGE_SEND_POLICY,
  nudgeFacts,
  recipientState,
  recordProviderId,
  recordSendAttempt,
  SEQUENCE_STOP_CANCEL_REASON,
  sequenceHold,
  withdrawSendAttempt,
  type Alerter,
  type MessageCancelReason,
  type QueuedMessage,
  type SequenceHold,
} from '@sp/db';
import {
  canSendNudge,
  isCommercial,
  mayNudge,
  sendPolicy,
  STORED_MESSAGE_KIND,
  unsubscribeLinks,
  unsubscribeToken,
  waitsForStream,
  type Keyring,
  type MessageKind,
  type NudgeKind,
} from '@sp/domain';
import {
  checkNudge,
  NoteEmail,
  nudgeNote,
  renderEmail,
  SlotError,
  type NudgeWords,
} from '@sp/emails';
import { EmailRefusedError, EmailTransportError, type Mailer } from '@sp/integrations';
import type postgres from 'postgres';
import { createElement } from 'react';

import { defineJob } from './jobs';

/**
 * The message send pipeline (plan 4.1 messages, 3.7): the job a `queueMessage()` call queued
 * renders its message with the template the row names and sends it through the mailer, which
 * picks the sending stream for its kind and adds the unsubscribe headers commercial mail needs.
 * The row records the outcome: sent with the provider's ID, or cancelled with a reason.
 */

/** What a template is given to render a message. */
export interface RenderContext {
  /** The send job's transaction, to read what the message is about. */
  sql: postgres.TransactionSql;
  company: CompanyIdentity;
  /** PUBLIC_ORIGIN, for links back to the site. */
  origin: string;
  /** The hosts that are ours (`ourHosts`): no link in an email leads anywhere else. */
  ourHosts: readonly string[];
  /** The footer unsubscribe link, for commercial mail; null otherwise. */
  unsubscribeUrl: string | null;
  /** The sealing keyring, for tokens in links (the lead token on the sequence button). */
  sealing: Keyring;
  /** The send job's clock. */
  now: Date;
}

/**
 * Thrown by a template that can never render its message (a variant that was never approved, a
 * slot with no value): the message is cancelled as refused and the founders are alerted, rather
 * than the job retrying something that cannot pass.
 */
export class RenderRefused extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = 'RenderRefused';
  }
}

export interface RenderedMessage {
  subject: string;
  html: string;
  text: string;
}

/**
 * A message template. Rendering must give the same message every time for the same row: a retry
 * after a lost answer sends the same content under the same idempotency key. Null says that what the
 * message is about is no longer so: then it does not go.
 */
export interface MessageTemplate {
  /** The kind of mail it renders: its switch, its sending stream and how the row records it. */
  kind: Exclude<MessageKind, NudgeKind>;
  /** For an answer: when the person wrote what it answers, which `sendPolicy` goes by. */
  askedAt?: (message: QueuedMessage, sql: postgres.TransactionSql) => Promise<Date | null>;
  /** For mail that helps nobody later: one that waited this long is not sent, and we hear of it. */
  staleAfterSeconds?: number;
  render(message: QueuedMessage, context: RenderContext): Promise<RenderedMessage | null>;
}

/**
 * A nudge's template says the words and nothing else. The job checks them (plan 11.4, 11.5) and
 * lays them out itself, so a nudge that was not checked cannot go out. Null says that there is
 * nothing left to say, because what it is about was put right: then it does not go.
 */
export interface NudgeTemplate {
  kind: NudgeKind;
  words(message: QueuedMessage, context: RenderContext): Promise<NudgeWords | null>;
}

export type MessageTemplates = Readonly<Record<string, MessageTemplate | NudgeTemplate>>;

export interface SendDeps {
  sql: postgres.Sql;
  mailer: Mailer;
  templates: MessageTemplates;
  company: CompanyIdentity;
  origin: string;
  ourHosts: readonly string[];
  sealing: Keyring;
  alerter: Alerter;
  clock?: () => Date;
  /**
   * Queues the message's send again in HOLD_RECHECK_SECONDS, for a held message that must wait
   * under its own key; the job itself then ends without spending a retry.
   */
  defer?: (messageId: string, requestId: string) => Promise<unknown>;
}

/** How often a held message that may have reached Resend checks whether its hold has lifted. */
export const HOLD_RECHECK_SECONDS = 15 * 60;

/**
 * How long after its first try a message that may have reached Resend may still be sent: inside
 * the 24 hours Resend keeps an idempotency key, so a repeat is answered with the first email.
 * Past it, it is given up (`send_failed`).
 */
export const HOLD_KEY_WINDOW_MS = 23 * 3_600_000;

export type SendOutcome =
  | { status: 'sent'; providerId: string | null }
  | { status: 'already_done' }
  | { status: 'missing' }
  | { status: 'cancelled'; reason: Exclude<MessageCancelReason, 'refused'> }
  | { status: 'refused'; templateId: string; detail: string }
  /**
   * Waiting: a sequence email under its own key for what holds the sequence (HOLD_KEY_WINDOW_MS),
   * or a nudge or an invitation for the creator's stream to end.
   */
  | { status: 'held'; hold: SequenceHold | 'live' };

/** Thrown inside the send's savepoint to undo the "sending" mark when the mailer suppresses. */
class Suppressed extends Error {
  constructor(readonly reason: Exclude<MessageCancelReason, 'refused'>) {
    super(reason);
  }
}

const isPgError = (error: unknown, code: string): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === code;

/**
 * Sends one queued message, at most once:
 * - the row is locked for the whole send, so two jobs never send it together;
 * - a message already sent or cancelled is left alone;
 * - the send policy is asked first (an unsubscribe, a switched-off kind, a bounce, a complaint or
 *   a founder's stop cancels it);
 * - a nudge has to pass the whole message gate (11.4): one that may never go is cancelled, one to
 *   somebody who is live waits, and each takes its place in the gap before it goes (T32). What we
 *   tell a creator of a playtest waits for their stream as well;
 * - the mailer sends with the row's idempotency key, so a retry after a lost answer gets the
 *   provider's first answer back instead of a second email; Resend refusing the key as used for
 *   other content means that first attempt was accepted, and it is recorded as sent;
 * - a transient failure (Resend unreachable, rate limited or failing, the database) throws, and
 *   the job is retried with backoff; one that cannot pass later (an unknown template, a message
 *   the mailer or Resend refuses) cancels the message and alerts the founders.
 */
export async function sendQueuedMessage(
  deps: SendDeps,
  messageId: string,
  /** Tries of this message before this one (the job's retry count); 0 on its first. */
  previousTries = 0,
): Promise<SendOutcome> {
  const now = (deps.clock ?? (() => new Date()))();
  // The alert a failed message raises, once its outcome has committed.
  let failure: { templateId: string; reason: MessageCancelReason; detail: string } | null = null;
  // This try's record, committed before the transaction (see `recordSendAttempt`). It stands only
  // if the try asked Resend and got no definite answer: anything else withdraws it.
  const attemptId = await recordSendAttempt(deps.sql, messageId, now);
  let askedResend = false;
  let mailerFailedEarly = false;
  let definiteNo = false;
  let outcome: SendOutcome;
  try {
    outcome = await sendInTransaction();
  } finally {
    if (!askedResend || definiteNo) {
      await withdrawSendAttempt(deps.sql, attemptId).catch(() => undefined);
    }
  }

  // A sent or ended message's tries no longer matter.
  if (outcome.status !== 'held' && outcome.status !== 'missing') {
    await clearSendAttempts(deps.sql, messageId).catch(() => undefined);
  }
  // The outcome is committed first, so it is recorded even when the founders cannot be told (the
  // alert email goes through the same Resend). If the alert cannot be raised, this throws and the
  // job is retried, and the retry raises it again: a failure is never silent.
  if (failure) await raiseFailure(deps, messageId, failure, previousTries);
  // A template that sends again ends its failure incidents, so the next failure alerts afresh.
  if (outcome.status === 'sent') await clearFailures(deps, messageId);
  return outcome;

  async function sendInTransaction(): Promise<SendOutcome> {
    return deps.sql.begin(async (tx): Promise<SendOutcome> => {
      const message = await lockMessage(tx, messageId, attemptId);
      if (!message) return { status: 'missing' };
      if (message.sentAt || message.cancelledAt) {
        // A retry after an alert could not be raised raises it again, unless it was told already.
        if (
          message.cancelledAt &&
          message.cancelReason &&
          FAILURE_REASONS.has(message.cancelReason) &&
          (await alertStillOwed(tx, message.templateId, message.cancelReason, message.cancelledAt))
        ) {
          failure = {
            templateId: message.templateId,
            reason: message.cancelReason,
            detail: `cancelled as ${message.cancelReason}`,
          };
        }
        return { status: 'already_done' };
      }

      // Whether an earlier try may have reached Resend: one was recorded and not withdrawn (a try
      // that died with the worker, or failed without a definite answer).
      const maybeSent = message.maybeSentSince !== null;
      // A refusal then may follow a try Resend accepted with its answer lost, so it is recorded as
      // possibly received: a sequence step is then never sent again (T31).
      const refuse = async (detail: string): Promise<SendOutcome> => {
        const reason = maybeSent ? 'refused_maybe_sent' : 'refused';
        await cancelMessage(tx, message.id, reason, now);
        failure = { templateId: message.templateId, reason, detail };
        return { status: 'refused', templateId: message.templateId, detail };
      };
      const template = deps.templates[message.templateId];
      if (!template) return refuse(`no template ${message.templateId}`);
      if (STORED_MESSAGE_KIND[template.kind] !== message.kind) {
        return refuse(`template ${message.templateId} sends ${template.kind}, not ${message.kind}`);
      }
      // Some count as one they got when they are stopped after such a try: a nudge, which holds the
      // gap (T32), and news of a playtest, which they may have to hear a correction of.
      const counts = message.kind === 'nudge' || template.kind === 'playtest_invite';
      const cancel = async (why: Exclude<MessageCancelReason, 'refused'>): Promise<SendOutcome> => {
        const reason = maybeSent && counts ? 'maybe_sent' : why;
        await cancelMessage(tx, message.id, reason, now);
        return { status: 'cancelled', reason };
      };
      // Held back for now, and not for good. One that never reached Resend is cancelled, and its job
      // queues it again once the hold lifts. One that may have reached it waits under its own key,
      // re-checked every HOLD_RECHECK_SECONDS without spending a retry, until its window runs out.
      const holdBack = async (hold: SequenceHold): Promise<SendOutcome> => {
        if (maybeSent) return { status: 'held', hold };
        await cancelMessage(tx, message.id, 'paused', now);
        return { status: 'cancelled', reason: 'paused' };
      };
      const staleAfter = 'staleAfterSeconds' in template ? template.staleAfterSeconds : undefined;
      if (staleAfter && now.getTime() - message.createdAt.getTime() >= staleAfter * 1000) {
        return refuse(`it waited for ${staleAfter} seconds or more, and is of no use by now`);
      }

      // A sequence email goes only while the lead's sequence runs (11.2): checked here, in the
      // transaction that sends it, with the lead locked first, so a sign-up, reply or unsubscribe
      // that commits before this point is never followed by another sequence email. The address's
      // suppressions and choices are read after the lock as well.
      if (message.kind === 'sequence' && message.leadId) {
        const stop = await leadSequenceStop(tx, message.leadId);
        if (stop) {
          const reason = SEQUENCE_STOP_CANCEL_REASON[stop];
          await cancelMessage(tx, message.id, reason, now);
          return { status: 'cancelled', reason };
        }
      }

      // A message that may have reached Resend is only sent again while Resend still knows its
      // key, which answers a repeat with the first email; past that window a send could be a
      // second copy, so it is given up, counted as possibly received, and the founders told.
      if (
        message.maybeSentSince &&
        now.getTime() - message.maybeSentSince.getTime() >= HOLD_KEY_WINDOW_MS
      ) {
        await cancelMessage(tx, message.id, 'send_failed', now);
        failure = {
          templateId: message.templateId,
          reason: 'send_failed',
          detail:
            "its first try may have reached Resend, and Resend's idempotency window has passed",
        };
        return { status: 'cancelled', reason: 'send_failed' };
      }

      if (message.kind === 'sequence' && message.leadId) {
        // The `lead_waves` switch is off, the lead's wave is paused, a reply of theirs still waits for
        // what follows from it, or the playtest that it is about is over.
        const hold = await sequenceHold(tx, message.leadId, { id: message.id, now });
        if (hold) return holdBack(hold);
      } else if (template.kind === 'playtest_invite' || template.kind === 'launch') {
        // That switch holds these too, also what was queued before it went off.
        if (!(await leadMailRuns(tx))) return holdBack('switch');
      }

      const links = isCommercial(template.kind)
        ? unsubscribeLinks(deps.origin, unsubscribeToken(deps.sealing, message.recipient))
        : null;
      const context: RenderContext = {
        sql: tx,
        company: deps.company,
        origin: deps.origin,
        ourHosts: deps.ourHosts,
        unsubscribeUrl: links?.page ?? null,
        sealing: deps.sealing,
        now,
      };
      let askedAt: Date | null = null;
      let rendered: RenderedMessage;
      try {
        if ('words' in template) {
          const facts = await nudgeFacts(
            tx,
            {
              kind: template.kind,
              // Every nudge has one (messages' own check).
              creatorId: String(message.creatorId),
              recipient: message.recipient,
              queuedAt: message.createdAt,
            },
            now,
          );
          const may = mayNudge(facts);
          if (!may.send && !may.wait) return await cancel(may.reason);
          const words = await template.words(message, context);
          if (!words) return await cancel('streamer_action');
          const { leadFilled, problems } = checkNudge(words, deps);
          const gate = canSendNudge({ ...facts, leadFilled, draftProblems: problems.length });
          if (!gate.send) {
            if (gate.wait) return { status: 'held', hold: gate.reason };
            const flaw =
              problems.length > 0
                ? `it breaks the rules for drafts (${problems.join(', ')})`
                : 'it does not lead with their money, a fix or an opportunity';
            return await refuse(`template ${message.templateId}: ${flaw}`);
          }
          const note = nudgeNote(words, context);
          rendered = {
            subject: note.subject,
            ...(await renderEmail(createElement(NoteEmail, note))),
          };
        } else {
          askedAt = (await template.askedAt?.(message, tx)) ?? null;
          // The launch email goes by the very sign-up it is about, as it stands now, and what is
          // for a streamer by whether they still have an account.
          const { notifySignupId: signupId, creatorId } = message;
          const state = await recipientState(tx, message.recipient, now, { signupId, creatorId });
          const decision = sendPolicy(template.kind, state, askedAt);
          if (!decision.send) return await cancel(decision.reason);
          const said = await template.render(message, context);
          if (!said) return await cancel('overtaken');
          rendered = said;
          // An invitation to a playtest is no nudge, but it does not disturb a stream either.
          if (template.kind === 'playtest_invite' && creatorId) {
            const live = await isCreatorLive(tx, creatorId, now);
            if (waitsForStream({ live, now, queuedAt: message.createdAt })) {
              return { status: 'held', hold: 'live' };
            }
          }
        }
      } catch (error) {
        if (error instanceof RenderRefused || error instanceof SlotError) {
          return refuse(`template ${message.templateId}: ${error.message}`);
        }
        throw error;
      }

      try {
        return await tx.savepoint(async (sp): Promise<SendOutcome> => {
          await markMessageSending(sp, message.id, now);
          askedResend = true;
          let mailerAnswered = false;
          let result: Awaited<ReturnType<Mailer['send']>>;
          try {
            result = await deps.mailer.send(
              {
                kind: template.kind,
                to: message.recipient,
                subject: rendered.subject,
                html: rendered.html,
                text: rendered.text,
                idempotencyKey: message.idempotencyKey,
                askedAt,
                ...(links ? { unsubscribeUrl: links.page, oneClickUrl: links.oneClick } : {}),
                tags: { kind: template.kind },
              },
              // On this very connection: a send must never wait for a second one.
              (email) => recipientState(sp, email, now),
            );
            mailerAnswered = true;
          } finally {
            // Only the transport raises EmailTransportError: any other error from the mailer (its
            // own database lookup, say) came before the request, so Resend was never asked.
            if (!mailerAnswered) mailerFailedEarly = true;
          }
          if (result.status === 'suppressed') throw new Suppressed(result.reason);
          await recordProviderId(sp, message.id, result.id);
          return { status: 'sent', providerId: result.id };
        });
      } catch (error) {
        // Resend certainly did not take this try: the mailer stopped or refused it before any
        // request, Resend refused it (a 4xx), or rate limited it. Its record is withdrawn.
        if (
          error instanceof Suppressed ||
          error instanceof EmailRefusedError ||
          (mailerFailedEarly && !(error instanceof EmailTransportError)) ||
          (error instanceof EmailTransportError &&
            (error.status === 429 || (!error.retryable && error.status !== 409)))
        ) {
          definiteNo = true;
        }
        if (error instanceof Suppressed) return cancel(error.reason);
        // Another nudge to this creator holds the gap (T32).
        if (isPgError(error, '23P01')) return cancel('nudge_gap');
        if (error instanceof EmailTransportError && error.status === 409 && !error.retryable) {
          // The key was used before with other content: an earlier attempt was accepted.
          await markMessageSending(tx, message.id, now);
          return { status: 'sent', providerId: null };
        }
        if (
          error instanceof EmailRefusedError ||
          (error instanceof EmailTransportError && !error.retryable)
        ) {
          return refuse(error.message);
        }
        throw error;
      }
    });
  }
}

/** The cancel reasons that mean a message failed rather than was stopped on purpose. */
const FAILURE_REASONS: ReadonlySet<MessageCancelReason> = new Set([
  'refused',
  'refused_maybe_sent',
  'send_failed',
]);

/**
 * Whether a failed message's alert may still be owed on a retry: not when a later message of the
 * template has gone (its send closed the incident after telling the founders), unless that
 * incident is still open and untold. Raising again then would open a second incident, and a
 * second email, for a failure already reported. Both times compared are the send job's clock.
 */
async function alertStillOwed(
  tx: postgres.TransactionSql,
  templateId: string,
  reason: MessageCancelReason,
  cancelledAt: Date,
): Promise<boolean> {
  const [row] = await tx<{ sentSince: boolean; untold: boolean }[]>`
    SELECT
      EXISTS (
        SELECT 1 FROM messages WHERE template_id = ${templateId} AND sent_at >= ${cancelledAt}
      ) AS "sentSince",
      EXISTS (
        SELECT 1 FROM alert_incidents
        WHERE key = ${failureKey(reason, templateId)} AND cleared_at IS NULL AND notified_at IS NULL
      ) AS untold
  `;
  return !row?.sentSince || Boolean(row?.untold);
}

/** One incident per template and kind of failure, so a broken template alerts once. */
const failureKey = (reason: MessageCancelReason, templateId: string) =>
  `${reason === 'send_failed' ? 'message_send_failed' : 'message_refused'}:${templateId}`;

async function raiseFailure(
  deps: SendDeps,
  messageId: string,
  failure: { templateId: string; reason: MessageCancelReason; detail: string },
  previousTries: number,
): Promise<void> {
  await deps.alerter.raise({
    key: failureKey(failure.reason, failure.templateId),
    title:
      failure.reason === 'send_failed'
        ? `Messages from template ${failure.templateId} could not be sent after every retry`
        : `Messages from template ${failure.templateId} could not be sent`,
    detail: { messageId, reason: failure.detail, tries: previousTries + 1 },
  });
}

/** Best effort: a send that went never fails for want of closing an incident. */
async function clearFailures(deps: SendDeps, messageId: string): Promise<void> {
  try {
    const [row] = await deps.sql<{ templateId: string }[]>`
      SELECT template_id AS "templateId" FROM messages WHERE id = ${messageId}
    `;
    if (!row) return;
    await deps.alerter.clear(failureKey('refused', row.templateId));
    await deps.alerter.clear(failureKey('send_failed', row.templateId));
  } catch {
    // The next send of the template tries again.
  }
}

/**
 * Gives a message up after its last try failed for a reason a retry could have fixed (Resend
 * unreachable or failing for the whole retry window): it is cancelled as `send_failed`, which a
 * sequence counts as possibly received since a try may have been accepted, or as `refused` when
 * no try is left standing (Resend never took one), and then the founders are alerted once per
 * template. It waits up to 30 seconds for a try still holding the message;
 * if that try does not finish, or the alert cannot be raised, it throws, so the job ends failed
 * and the watchdog reports it.
 */
export async function giveUpMessage(
  deps: SendDeps,
  messageId: string,
  cause: unknown,
): Promise<'given_up' | 'done'> {
  const now = (deps.clock ?? (() => new Date()))();
  const result = await deps.sql.begin(async (tx) => {
    await tx`SET LOCAL lock_timeout = '30s'`;
    const [row] = await tx<
      {
        templateId: string;
        sentAt: Date | null;
        cancelledAt: Date | null;
        cancelReason: MessageCancelReason | null;
      }[]
    >`
      SELECT template_id AS "templateId", sent_at AS "sentAt", cancelled_at AS "cancelledAt",
             cancel_reason AS "cancelReason"
      FROM messages WHERE id = ${messageId} FOR UPDATE
    `;
    if (!row || row.sentAt || row.cancelReason) {
      // Done before: its alert is raised again only if the founders may not have been told.
      const owed =
        row?.cancelReason &&
        row.cancelledAt &&
        FAILURE_REASONS.has(row.cancelReason) &&
        (await alertStillOwed(tx, row.templateId, row.cancelReason, row.cancelledAt));
      return {
        state: 'done' as const,
        templateId: row?.templateId,
        reason: owed ? row.cancelReason : null,
      };
    }
    // With no try left standing, Resend never took it (every try rate limited, refused, or
    // stopped before the request): it is refused, so a sequence step is tried again. Otherwise a
    // try may have reached Resend, and it counts as possibly received.
    const [standing] = await tx<{ standing: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM message_send_attempts WHERE message_id = ${messageId} AND NOT withdrawn
      ) AS standing
    `;
    const reason = standing?.standing ? ('send_failed' as const) : ('refused' as const);
    await cancelMessage(tx, messageId, reason, now);
    return { state: 'given_up' as const, templateId: row.templateId, reason };
  });
  await clearSendAttempts(deps.sql, messageId).catch(() => undefined);
  if (result.templateId && result.reason && FAILURE_REASONS.has(result.reason)) {
    await raiseFailure(
      deps,
      messageId,
      {
        templateId: result.templateId,
        reason: result.reason,
        detail: cause instanceof Error ? cause.message : 'unknown error',
      },
      MESSAGE_SEND_POLICY.retryLimit,
    );
  }
  return result.state;
}

/**
 * How fast mail leaves: this many at a time, each looking for its next one half a second after it
 * began the last, so about four a second. A big streamer can bring hundreds of people to the checkout
 * within a minute, and each of them waits for a sign-in code that is of no use after ten minutes.
 * Resend takes ten requests a second. Every send holds a connection while Resend answers, and the
 * worker's other jobs need one as well, which decides the size of its pool (main.ts).
 */
export const SEND_PACE = { concurrency: 2, pollSeconds: 0.5 } as const;

/** The worker job behind `queueMessage()` (@sp/db). */
export const messageSendJob = (deps: SendDeps) =>
  defineJob<{ messageId: string }>({
    name: MESSAGE_SEND_JOB,
    ...MESSAGE_SEND_POLICY,
    ...SEND_PACE,
    handler: async ({ messageId }, context) => {
      let outcome: SendOutcome;
      try {
        outcome = await sendQueuedMessage(deps, messageId, context.retryCount);
        if (outcome.status === 'held') {
          // Waiting for its hold to lift: checked again later by a new job, not a retry.
          await deps.defer?.(messageId, context.requestId);
          context.log.info({ messageId, ...outcome }, 'message held back');
          return;
        }
      } catch (error) {
        // The last try: finish the message rather than leave it unsent for good.
        if (context.retryCount >= MESSAGE_SEND_POLICY.retryLimit) {
          const result = await giveUpMessage(deps, messageId, error);
          context.log.error({ messageId, err: error, result }, 'message given up');
          return;
        }
        throw error;
      }
      // The message ID and outcome only: never the address.
      if (outcome.status === 'refused')
        context.log.error({ messageId, ...outcome }, 'message refused');
      else context.log.info({ messageId, ...outcome }, 'message send');
    },
  });
