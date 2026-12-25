import { storeReply, type TransactionalQueue } from '@sp/db';
import { quotedRecipients, type AutomaticMail, type Keyring, type Logger } from '@sp/domain';
import {
  automaticMail,
  UnreadableMailError,
  wordsOf,
  type InboundMail,
  type InboundSource,
} from '@sp/integrations';
import type postgres from 'postgres';

import { defineJob } from './jobs';

/**
 * What happens to the replies people send us (plan 11.3). Steps 1 and 2, the intake: each message
 * that waits at the source is read once, matched to its lead or creator, freed of the history
 * quoted with it, stored with its words sealed and queued to be classified. What belongs to a
 * support conversation goes there instead, to a founder (14.1). Whoever asks us to stop is
 * unsubscribed before any of that is written (`storeReply`).
 */

export const REPLY_INTAKE_JOB = 'reply-intake';

/** Messages taken in per run: a wave's replies are in within minutes. */
export const REPLY_INTAKE_BATCH = 50;

export interface ReplyIntakeDeps {
  sql: postgres.Sql;
  source: InboundSource;
  /** Queues the classify job in the transaction that stores the reply. */
  queue: TransactionalQueue;
  sealing: Keyring;
  /** The domains we send from: mail from them is our own, come back. */
  ownDomains: readonly string[];
  batch?: number;
  clock?: () => Date;
}

/** Why a program sent it, if one did: our own mail, come back, counts too. */
function sentByProgram(mail: InboundMail, own: readonly string[]): AutomaticMail | null {
  const domain = mail.from?.slice(mail.from.lastIndexOf('@') + 1) ?? '';
  return own.includes(domain) ? 'auto_reply' : automaticMail(mail);
}

/** PostgreSQL quotes the row it refused in an error's `detail`, and with it someone's address. */
export function withoutRow(error: unknown): unknown {
  if (error instanceof Error && 'detail' in error) error.detail = undefined;
  return error;
}

/**
 * Takes in what waits at the source, the oldest first. A message is done there only once it is
 * stored here, or when it can never be read; the same one again is stored once. One that fails
 * stays for the next run, and fails this run, which alerts the founders (3.8), after the others
 * are in. Logs carry the source's IDs and counts: never an address or a word of what was written.
 */
export async function takeReplies(
  deps: ReplyIntakeDeps,
  context: { requestId: string; log: Pick<Logger, 'info' | 'warn'> },
): Promise<{ stored: number; support: number; repeated: number; unreadable: number }> {
  const clock = deps.clock ?? (() => new Date());
  const counts = { stored: 0, support: 0, repeated: 0, unreadable: 0 };
  const failures: unknown[] = [];
  for (const id of await deps.source.waiting(deps.batch ?? REPLY_INTAKE_BATCH)) {
    try {
      const mail = await deps.source.read(id);
      if (mail.from === null) throw new UnreadableMailError('the message names no sender');
      const words = wordsOf(mail);
      const reply = await storeReply(
        deps.sql,
        deps,
        {
          providerMessageId: `${deps.source.name}:${id}`,
          sender: mail.from,
          senderCheck: mail.senderCheck,
          words: {
            subject: mail.subject,
            ...words,
            attachments: mail.attachments,
            quotedFor: quotedRecipients(deps.sealing, `${mail.text ?? ''}\n${mail.html ?? ''}`),
          },
          automatic: sentByProgram(mail, deps.ownDomains),
          receivedAt: mail.receivedAt,
        },
        { requestId: context.requestId, now: clock() },
      );
      await deps.source.done(id);
      counts[reply.status] += 1;
      if (reply.status === 'stored') {
        const { id: replyId, from, stopped, next } = reply;
        context.log.info({ replyId, from, stopped, next }, 'reply stored');
      } else if (reply.status === 'support') {
        const { id: messageId, threadId, stopped } = reply;
        context.log.info({ messageId, threadId, stopped }, 'support message stored');
      }
    } catch (error) {
      if (!(error instanceof UnreadableMailError)) {
        failures.push(withoutRow(error));
        continue;
      }
      // Trying again cannot help: said once, and out of the way of the others.
      context.log.warn({ message: id, reason: error.message }, 'a message cannot be read');
      await deps.source.done(id);
      counts.unreadable += 1;
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, 'some replies could not be stored yet');
  }
  return counts;
}

/** Looks at the source every minute; a run that fails is made up for by the next. */
export const replyIntakeJob = (deps: ReplyIntakeDeps) =>
  defineJob<Record<string, never>>({
    name: REPLY_INTAKE_JOB,
    cron: '* * * * *',
    retryLimit: 0,
    retryDelaySeconds: 1,
    // A mailbox or an API that is slow to answer, message by message.
    expireInSeconds: 300,
    handler: async (_payload, context) => {
      const counts = await takeReplies(deps, context);
      if (Object.values(counts).some((count) => count > 0)) {
        context.log.info(counts, 'replies taken in');
      }
    },
  });
