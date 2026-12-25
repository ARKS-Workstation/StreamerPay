import {
  approvedSequenceVariants,
  askForDraft,
  closeLead,
  getReply,
  keepChannel,
  lockReply,
  questionToFounders,
  queueMessage,
  recipientState,
  recordReplyEngaged,
  reopenLead,
  repliesDue,
  repliesForgotten,
  REPLY_CLASSIFY_JOB,
  REPLY_CLASSIFY_POLICY,
  REPLY_SIGN_IN_STEP,
  REPLY_SIGN_IN_TEMPLATE_ID,
  replySignInKey,
  replyToFounders,
  openReplyWords,
  reviveDrafts,
  saveClassification,
  SEND_WINDOW_HOURS,
  settleReply,
  signInAnswer,
  stopWriting,
  type Alerter,
  type MessageCancelReason,
  type ReplyWords,
  type StoredReply,
  type TransactionalQueue,
} from '@sp/db';
import {
  channelUrlsInText,
  FOUNDER_REASONS,
  founderReason,
  replyActions,
  sendPolicy,
  supportReferenceIn,
  wantsDraft,
  type Keyring,
  type Logger,
  type ReplyActions,
} from '@sp/domain';
import { ClaudeApiError, classifyReply, type Claude } from '@sp/integrations';
import type postgres from 'postgres';

import { claudeAnswers, claudeFailed, refusedByApi } from './claude-alert';
import { defineJob } from './jobs';
import { withoutRow } from './replies';
import { pickVariant, usableVariants } from './sequence';

/**
 * What follows from a stored reply (plan 11.3 steps 3 to 5, P22, P23). `reply-classify` asks Claude
 * what the person wants, then acts on it. `reply-actions` does every minute what is still due: what
 * goes with the category a founder gave a reply, and what waited or failed before. A question gets a
 * draft of an answer from `reply-draft` while it waits for a founder.
 *
 * Claude only sorts. `replyActions` says what each category leads to, and `actOnReply` does it in
 * one transaction with the reply locked, so a repeated job, or two at once, do it once. Whatever
 * Claude cannot settle goes to the founders, and nothing goes unread because a service is down.
 * Logs carry IDs and outcomes: never an address or a word of what was written.
 */

export const REPLY_ACTIONS_JOB = 'reply-actions';

/** Replies acted on per run. */
export const REPLY_ACTIONS_BATCH = 500;

/** The alert raised while leads wait for an approved sign-in reply. */
export const REPLY_WAITING_ALERT = `reply_waiting:${REPLY_SIGN_IN_STEP}`;

export interface ReplyActionDeps {
  sql: postgres.Sql;
  /** Queues the send job and the draft job, each in the transaction that writes its row. */
  queue: TransactionalQueue;
  sealing: Keyring;
  alerter: Alerter;
  clock?: () => Date;
}

export interface ReplyClassifyDeps extends ReplyActionDeps {
  /** Null without an API key: the founders then sort every reply themselves. */
  claude: Claude | null;
}

/**
 * Where a reply stands after a run: nothing more is due (`settled`), a founder has to look
 * (`founder`), the sign-in email is on its way (`answering`) or waits for approved wording
 * (`waiting`), or nobody has said yet what the person wants (`unsorted`). `done`: it stood so
 * before.
 */
export type ReplyOutcome =
  'settled' | 'founder' | 'answering' | 'waiting' | 'unsorted' | 'done' | 'missing';

const clockOf = (deps: ReplyActionDeps): Date => (deps.clock ?? (() => new Date()))();

/** Does what goes with a reply's category, a founder's before Claude's. */
export async function actOnReply(
  deps: ReplyActionDeps,
  id: string,
  requestId: string,
): Promise<ReplyOutcome> {
  const now = clockOf(deps);
  return deps.sql.begin(async (tx): Promise<ReplyOutcome> => {
    const reply = await lockReply(tx, id);
    if (!reply) return 'missing';
    if (reply.done) return 'done';
    const { classification, label, leadId } = reply;
    if (!label && !classification) return 'unsorted';
    const words = wordsOf(deps.sealing, reply);
    const actions = actionsFor(reply, words);

    if (actions.stop && !stoppedBefore(reply)) {
      await stopWriting(tx, [reply.sender, ...(words?.quotedFor ?? [])], {
        source: label ? `founder:${reply.founderId ?? 'unknown'}` : 'reply_classifier',
        now,
        askedAt: reply.receivedAt,
      });
    }
    if (actions.engaged) await recordReplyEngaged(tx, reply, now);
    if (leadId && actions.close) await closeLead(tx, leadId);
    else if (leadId && label && classification?.category === 'not_a_streamer') {
      await reopenLead(tx, leadId);
    }
    if (leadId && actions.channel) {
      const channel =
        classification?.channel_urls[0] ??
        // Claude found none, and a founder says there is one.
        (label === 'sent_channel_link' ? channelUrlsInText(words?.text ?? '')[0] : undefined);
      if (channel) await keepChannel(tx, leadId, channel);
    }

    let founder = actions.founder;
    if (leadId && actions.invite) {
      const answer = await answerWithSignIn(tx, deps.queue, { ...reply, leadId }, requestId, now);
      if (answer === 'answering' || answer === 'waiting') return answer;
      founder = answer === 'answered' ? null : answer.founder;
    }
    const question = wantsDraft({ sorted: classification, label, from: reply.from });
    if (question) await askForDraft(tx, deps.queue, id, { requestId, now });
    if (founder && !label) {
      await replyToFounders(tx, reply, founder, now);
      return 'founder';
    }
    // A founder who has seen a reply is not asked about it again, except for the answer to what
    // they say is a question.
    if (question) await questionToFounders(tx, reply, now);
    await settleReply(tx, id, now);
    return question ? 'founder' : 'settled';
  });
}

/** What a reply says, or null when it cannot be opened: what does not need it is still done. */
function wordsOf(sealing: Keyring, reply: StoredReply): ReplyWords | null {
  try {
    return openReplyWords(sealing, reply);
  } catch {
    return null;
  }
}

/** What follows from a reply's category. A founder's word is taken as it is. */
function actionsFor(reply: StoredReply, words: ReplyWords | null): ReplyActions {
  const { classification, label, from } = reply;
  if (label) {
    return replyActions({
      category: label,
      topics: [],
      doubt: null,
      from,
      senderCheck: 'pass',
      ...{ quotesUs: true, namesSupport: false, waits: false },
    });
  }
  if (!classification) throw new Error('the reply has no category');
  return replyActions({
    category: classification.category,
    topics: classification.question_topics,
    doubt: founderReason(classification),
    from,
    senderCheck: reply.senderCheck,
    quotesUs: (words?.quotedFor.length ?? 0) > 0,
    namesSupport: supportReferenceIn(words?.subject ?? '') !== null,
    waits: reply.waits,
  });
}

/**
 * They were unsubscribed for this very reply before: as it was stored, or when Claude sorted it.
 * They may have turned an email back on since, so it is not done twice.
 */
const stoppedBefore = (reply: StoredReply): boolean =>
  reply.model === 'keywords' ||
  (reply.label !== null && reply.classification?.category === 'unsubscribe');

const SEND_FAILED: ReadonlySet<MessageCancelReason> = new Set([
  'refused',
  'refused_maybe_sent',
  'send_failed',
]);
const NOT_SENT = { founder: 'The sign-in email to them could not be sent' };
const STOPPED = { founder: 'They want in, but our emails to them have stopped' };

/**
 * Answers a lead who wants in with the sign-in button (11.3): once per lead, in wording a founder
 * approved. The caller holds the lead's row, so two replies of theirs never send two.
 */
async function answerWithSignIn(
  tx: postgres.TransactionSql,
  queue: TransactionalQueue,
  reply: { leadId: string; receivedAt: Date },
  requestId: string,
  now: Date,
): Promise<'answered' | 'answering' | 'waiting' | { founder: string }> {
  const { leadId } = reply;
  const state = await signInAnswer(tx, leadId, reply.receivedAt);
  // They found the way in by themselves, or wrote after this that they do not stream (policy 6.5).
  if (!state || state.signedUp || state.closedSince) return 'answered';
  if (state.sentAt) {
    return state.sentAt >= reply.receivedAt
      ? 'answered'
      : { founder: 'They want in, and have had the sign-in email before' };
  }
  if (state.cancelReason) return SEND_FAILED.has(state.cancelReason) ? NOT_SENT : STOPPED;
  if (state.queuedAt) {
    // Past the send job's whole retry window, its job was lost.
    const waited = now.getTime() - state.queuedAt.getTime();
    return waited > SEND_WINDOW_HOURS * 3_600_000 ? NOT_SENT : 'answering';
  }
  if (!sendPolicy('lead_reply', await recipientState(tx, state.email)).send) return STOPPED;
  const variants = await approvedSequenceVariants(tx, [REPLY_SIGN_IN_STEP]);
  const variant = pickVariant(usableVariants(variants), state);
  if (!variant) return 'waiting';
  await queueMessage(tx, queue, {
    kind: 'lead_reply',
    recipient: state.email,
    templateId: REPLY_SIGN_IN_TEMPLATE_ID,
    idempotencyKey: replySignInKey(leadId),
    leadId,
    variantId: variant.id,
    requestId,
  });
  return 'answering';
}

/** Puts a reply that nothing has sorted before the founders. */
async function leaveUnsorted(
  deps: ReplyActionDeps,
  id: string,
  why: string,
): Promise<ReplyOutcome> {
  const now = clockOf(deps);
  return deps.sql.begin(async (tx): Promise<ReplyOutcome> => {
    const reply = await lockReply(tx, id);
    if (!reply) return 'missing';
    if (reply.done || reply.classification || reply.label) return 'done';
    await replyToFounders(tx, reply, why, now);
    return 'founder';
  });
}

/**
 * Sorts a stored reply and acts on it. Claude is asked outside any transaction, and its answer is
 * kept before it is acted on, so an action that fails is tried again without asking twice. While
 * the API gives no answer the job is retried; after its last try the founders get the reply as it
 * is, and hear that Claude cannot be reached.
 */
export async function classifyStoredReply(
  deps: ReplyClassifyDeps,
  id: string,
  context: { requestId: string; lastTry: boolean; signal?: AbortSignal },
): Promise<ReplyOutcome> {
  const reply = await getReply(deps.sql, id);
  if (!reply) return 'missing';
  if (reply.done) return 'done';
  if (reply.classification || reply.label) return actOnReply(deps, id, context.requestId);
  if (!deps.claude) return leaveUnsorted(deps, id, 'Claude is not set up, so nobody has read it');

  const { text, subject } = openReplyWords(deps.sealing, reply);
  let answer: Awaited<ReturnType<typeof classifyReply>>;
  try {
    answer = await classifyReply(
      deps.claude,
      { text, subject, stage: reply.stage },
      context.signal,
    );
  } catch (error) {
    if (!(error instanceof ClaudeApiError)) throw error;
    const outcome = context.lastTry
      ? await leaveUnsorted(deps, id, 'Claude could not be reached, so nobody has read it')
      : null;
    if (outcome || refusedByApi(error)) await claudeFailed(deps.alerter, error);
    if (!outcome) throw error;
    return outcome;
  }
  await claudeAnswers(deps.alerter);
  if (answer.status === 'unanswered') {
    return leaveUnsorted(deps, id, FOUNDER_REASONS[answer.founder]);
  }
  await saveClassification(deps.sql, id, { model: answer.model, classification: answer.output });
  return actOnReply(deps, id, context.requestId);
}

/**
 * Does what is still due on replies and their drafts, and gives the founders those whose job was
 * lost. One that fails does not stop the others: the failures are thrown together at the end.
 */
export async function runReplyActions(
  deps: ReplyActionDeps,
  requestId: string,
): Promise<Partial<Record<ReplyOutcome, number>>> {
  const counts: Partial<Record<ReplyOutcome, number>> = {};
  const failures: unknown[] = [];
  const each = async (ids: readonly string[], act: (id: string) => Promise<ReplyOutcome>) => {
    for (const id of ids) {
      try {
        const outcome = await act(id);
        counts[outcome] = (counts[outcome] ?? 0) + 1;
      } catch (error) {
        failures.push(withoutRow(error));
      }
    }
  };
  await each(await repliesDue(deps.sql, REPLY_ACTIONS_BATCH), (id) =>
    actOnReply(deps, id, requestId),
  );
  await each(await repliesForgotten(deps.sql, clockOf(deps)), (id) =>
    leaveUnsorted(deps, id, 'Sorting it failed on our side, so nobody has read it'),
  );

  await reviveDrafts(deps.sql, deps.queue, { requestId, now: clockOf(deps) }).catch(
    (error: unknown) => failures.push(withoutRow(error)),
  );

  if (counts.waiting) {
    await deps.alerter.raise({
      key: REPLY_WAITING_ALERT,
      title: 'Leads who want in wait for an approved sign-in reply',
      detail: {
        leads: counts.waiting,
        fix: 'Approve a Sign-in reply variant in the console; one without {{form_date}} fits every lead.',
      },
    });
  } else {
    await deps.alerter.clear(REPLY_WAITING_ALERT);
  }
  if (failures.length > 0) throw new AggregateError(failures, 'some replies are not settled yet');
  return counts;
}

/** Sorts one stored reply (`storeReply` queues it with the row). */
export const replyClassifyJob = (deps: ReplyClassifyDeps) =>
  defineJob<{ replyId: string }>({
    name: REPLY_CLASSIFY_JOB,
    ...REPLY_CLASSIFY_POLICY,
    handler: async ({ replyId }, context) => {
      const lastTry = context.retryCount >= REPLY_CLASSIFY_POLICY.retryLimit;
      try {
        const outcome = await classifyStoredReply(deps, replyId, { ...context, lastTry });
        logOutcome(context.log, { replyId, outcome });
      } catch (error) {
        throw withoutRow(error);
      }
    },
  });

const logOutcome = (
  log: Pick<Logger, 'info' | 'warn'>,
  entry: { replyId: string; outcome: ReplyOutcome },
) => {
  if (entry.outcome === 'missing') log.warn(entry, 'no such reply');
  else log.info(entry, 'reply sorted');
};

/** Every minute; a run that fails is made up for by the next. */
export const replyActionsJob = (deps: ReplyActionDeps) =>
  defineJob<Record<string, never>>({
    name: REPLY_ACTIONS_JOB,
    cron: '* * * * *',
    retryLimit: 0,
    retryDelaySeconds: 1,
    expireInSeconds: 300,
    handler: async (_payload, context) => {
      const counts = await runReplyActions(deps, context.requestId);
      if (Object.keys(counts).length > 0) context.log.info(counts, 'replies acted on');
    },
  });
