import {
  approvedAnswers,
  draftState,
  finishDraft,
  getReply,
  openReplyWords,
  REPLY_DRAFT_JOB,
  REPLY_DRAFT_POLICY,
  whyNoAnswer,
  type Alerter,
  type DraftWords,
  type ReplyDraftOutcome,
} from '@sp/db';
import type { Keyring } from '@sp/domain';
import { checkDraft } from '@sp/emails';
import { ClaudeApiError, draftAnswer, type Claude } from '@sp/integrations';
import type postgres from 'postgres';

import { claudeAnswers, claudeFailed, refusedByApi } from './claude-alert';
import { defineJob } from './jobs';
import { withoutRow } from './replies';

/**
 * Drafts an answer to a question from the answer bank (plan 11.3, P22), for the founder who opens
 * the reply in the queue. It writes one row, `reply_drafts`, and nothing here or after it sends
 * anything: an answer goes out with a founder's decision only (`sendAnswer`).
 *
 * A draft with a figure outside a slot or a foreign link is refused as it is made (AT-48): the
 * founder is shown it with what is wrong with it, and starts from an empty letter.
 */

export interface ReplyDraftDeps {
  sql: postgres.Sql;
  sealing: Keyring;
  alerter: Alerter;
  /** Null without an API key: the founders then write every answer themselves. */
  claude: Claude | null;
  /** The hosts that are ours (`ourHosts`): the only ones that a draft may link to. */
  ourHosts: readonly string[];
  clock?: () => Date;
}

/**
 * Drafts the answer that a reply waits for, once. Claude is asked outside any transaction. While
 * the API gives no answer the job is retried, and after its last try the founder is told that there
 * is no draft.
 */
export async function draftReplyAnswer(
  deps: ReplyDraftDeps,
  id: string,
  context: { lastTry: boolean; signal?: AbortSignal },
): Promise<ReplyDraftOutcome | 'missing'> {
  const { sql, sealing, claude } = deps;
  const now = () => (deps.clock ?? (() => new Date()))();
  const finish = async (
    outcome: Exclude<ReplyDraftOutcome, 'waiting'>,
    drafted: { model?: string; words?: DraftWords; answerIds?: readonly string[] } = {},
  ) => {
    await finishDraft(sql, sealing, id, { outcome, ...drafted }, now());
    return outcome;
  };

  const [state, reply] = await Promise.all([draftState(sql, id), getReply(sql, id)]);
  if (!state || !reply) return 'missing';
  if (state.outcome !== 'waiting') return state.outcome;
  // A founder has decided, or they asked us to stop: nobody will read a draft.
  if (!state.open || (await whyNoAnswer(sql, sealing, reply, now())) !== null) {
    return finish('not_needed');
  }
  const bank = await approvedAnswers(sql);
  if (bank.length === 0) return finish('no_answers');
  if (!claude) return finish('unavailable');

  const { text, subject } = openReplyWords(sealing, reply);
  let said: Awaited<ReturnType<typeof draftAnswer>>;
  try {
    said = await draftAnswer(claude, { text, subject }, bank, context.signal);
  } catch (error) {
    if (!(error instanceof ClaudeApiError)) throw error;
    if (context.lastTry || refusedByApi(error)) await claudeFailed(deps.alerter, error);
    if (!context.lastTry) throw error;
    return finish('unavailable');
  }
  await claudeAnswers(deps.alerter);
  const { model } = said;
  if (said.status === 'unanswered') return finish(said.founder, { model });
  const { missing, answerIds } = said.output;
  const problems = checkDraft(said.output.text, { ourHosts: deps.ourHosts });
  const words = { text: said.output.text, missing, doubt: said.founder, problems };
  const outcome = words.text === '' ? 'not_covered' : problems.length > 0 ? 'rejected' : 'drafted';
  return finish(outcome, { model, words, answerIds });
}

/** Drafts one answer (`askForDraft` queues it with the row it fills). */
export const replyDraftJob = (deps: ReplyDraftDeps) =>
  defineJob<{ replyId: string }>({
    name: REPLY_DRAFT_JOB,
    ...REPLY_DRAFT_POLICY,
    handler: async ({ replyId }, context) => {
      const lastTry = context.retryCount >= REPLY_DRAFT_POLICY.retryLimit;
      try {
        const outcome = await draftReplyAnswer(deps, replyId, { signal: context.signal, lastTry });
        if (outcome === 'missing') context.log.warn({ replyId, outcome }, 'no such draft');
        else context.log.info({ replyId, outcome }, 'answer drafted');
      } catch (error) {
        throw withoutRow(error);
      }
    },
  });
