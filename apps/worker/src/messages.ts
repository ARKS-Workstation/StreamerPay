import type { CompanyIdentity } from '@sp/config';
import {
  cancelMessage,
  leadSequenceStop,
  lockMessage,
  markMessageSending,
  MessageBusyError,
  MESSAGE_SEND_JOB,
  MESSAGE_SEND_POLICY,
  recipientState,
  recordProviderId,
  SEQUENCE_STOP_CANCEL_REASON,
  type Alerter,
  type MessageCancelReason,
  type QueuedMessage,
} from '@sp/db';
import {
  isCommercial,
  sendPolicy,
  STORED_MESSAGE_KIND,
  unsubscribeLinks,
  unsubscribeToken,
  type Keyring,
  type MessageKind,
} from '@sp/domain';
import { SlotError } from '@sp/emails';
import { EmailRefusedError, EmailTransportError, type Mailer } from '@sp/integrations';
import type postgres from 'postgres';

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
  /** The footer unsubscribe link, for commercial mail; null otherwise. */
  unsubscribeUrl: string | null;
  /** The sealing keyring, for tokens in links (the lead token on the sequence button). */
  sealing: Keyring;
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
 * after a lost answer sends the same content under the same idempotency key.
 */
export interface MessageTemplate {
  /** The kind of mail it renders: its switch, its sending stream and how the row records it. */
  kind: MessageKind;
  render(message: QueuedMessage, context: RenderContext): Promise<RenderedMessage>;
}

export type MessageTemplates = Readonly<Record<string, MessageTemplate>>;

export interface SendDeps {
  sql: postgres.Sql;
  mailer: Mailer;
  templates: MessageTemplates;
  company: CompanyIdentity;
  origin: string;
  sealing: Keyring;
  alerter: Alerter;
  clock?: () => Date;
}

export type SendOutcome =
  | { status: 'sent'; providerId: string | null }
  | { status: 'already_done' }
  | { status: 'missing' }
  | { status: 'cancelled'; reason: Exclude<MessageCancelReason, 'refused'> }
  | { status: 'refused'; templateId: string; detail: string };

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
 *   a founder's stop cancels it), and a nudge takes its place in the gap before it goes (T32);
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
  return deps.sql.begin(async (tx): Promise<SendOutcome> => {
    const message = await lockMessage(tx, messageId);
    if (!message) return { status: 'missing' };
    if (message.sentAt || message.cancelledAt) return { status: 'already_done' };

    // Cancelled and alerted before the commit: if the alert cannot be raised, nothing commits and
    // the job is retried, so a refusal is never silent. One incident per template, so a broken
    // template alerts once rather than once per message.
    // A refusal on a later try may follow an earlier try Resend accepted with its answer lost, so
    // it is recorded as possibly received: a sequence step is then never sent again (T31).
    const refuse = async (detail: string): Promise<SendOutcome> => {
      await cancelMessage(
        tx,
        message.id,
        previousTries > 0 ? 'refused_maybe_sent' : 'refused',
        now,
      );
      await deps.alerter.raise({
        key: `message_refused:${message.templateId}`,
        title: `Messages from template ${message.templateId} could not be sent`,
        detail: { messageId: message.id, reason: detail },
      });
      return { status: 'refused', templateId: message.templateId, detail };
    };
    const template = deps.templates[message.templateId];
    if (!template) return refuse(`no template ${message.templateId}`);
    if (STORED_MESSAGE_KIND[template.kind] !== message.kind) {
      return refuse(`template ${message.templateId} sends ${template.kind}, not ${message.kind}`);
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

    const decision = sendPolicy(template.kind, await recipientState(tx, message.recipient));
    if (!decision.send) {
      await cancelMessage(tx, message.id, decision.reason, now);
      return { status: 'cancelled', reason: decision.reason };
    }

    const links = isCommercial(template.kind)
      ? unsubscribeLinks(deps.origin, unsubscribeToken(deps.sealing, message.recipient))
      : null;
    let rendered: RenderedMessage;
    try {
      rendered = await template.render(message, {
        sql: tx,
        company: deps.company,
        origin: deps.origin,
        unsubscribeUrl: links?.page ?? null,
        sealing: deps.sealing,
      });
    } catch (error) {
      if (error instanceof RenderRefused || error instanceof SlotError) {
        return refuse(`template ${message.templateId}: ${error.message}`);
      }
      throw error;
    }

    try {
      return await tx.savepoint(async (sp): Promise<SendOutcome> => {
        await markMessageSending(sp, message.id, now);
        const result = await deps.mailer.send({
          kind: template.kind,
          to: message.recipient,
          subject: rendered.subject,
          html: rendered.html,
          text: rendered.text,
          idempotencyKey: message.idempotencyKey,
          ...(links ? { unsubscribeUrl: links.page, oneClickUrl: links.oneClick } : {}),
          tags: { kind: template.kind },
        });
        if (result.status === 'suppressed') throw new Suppressed(result.reason);
        await recordProviderId(sp, message.id, result.id);
        return { status: 'sent', providerId: result.id };
      });
    } catch (error) {
      if (error instanceof Suppressed) {
        await cancelMessage(tx, message.id, error.reason, now);
        return { status: 'cancelled', reason: error.reason };
      }
      // Another nudge to this creator holds the gap (T32).
      if (isPgError(error, '23P01')) {
        await cancelMessage(tx, message.id, 'nudge_gap', now);
        return { status: 'cancelled', reason: 'nudge_gap' };
      }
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

/**
 * Gives a message up after its last try failed for a reason a retry could have fixed (Resend
 * unreachable or failing for the whole retry window): it is cancelled as `send_failed`, which a
 * sequence counts as possibly received since a try may have been accepted, and the founders are
 * alerted once per template. A message another job is sending is left to that job.
 */
export async function giveUpMessage(
  deps: SendDeps,
  messageId: string,
  cause: unknown,
): Promise<'given_up' | 'busy' | 'done'> {
  const now = (deps.clock ?? (() => new Date()))();
  try {
    return await deps.sql.begin(async (tx) => {
      const message = await lockMessage(tx, messageId);
      if (!message || message.sentAt || message.cancelledAt) return 'done' as const;
      await cancelMessage(tx, message.id, 'send_failed', now);
      await deps.alerter.raise({
        key: `message_send_failed:${message.templateId}`,
        title: `Messages from template ${message.templateId} could not be sent after every retry`,
        detail: {
          messageId: message.id,
          reason: cause instanceof Error ? cause.message : 'unknown error',
        },
      });
      return 'given_up' as const;
    });
  } catch (error) {
    if (error instanceof MessageBusyError) return 'busy';
    throw error;
  }
}

/** The worker job behind `queueMessage()` (@sp/db). */
export const messageSendJob = (deps: SendDeps) =>
  defineJob<{ messageId: string }>({
    name: MESSAGE_SEND_JOB,
    ...MESSAGE_SEND_POLICY,
    handler: async ({ messageId }, context) => {
      let outcome: SendOutcome;
      try {
        outcome = await sendQueuedMessage(deps, messageId, context.retryCount);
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
