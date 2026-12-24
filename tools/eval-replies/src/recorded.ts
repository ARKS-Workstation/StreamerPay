import { claudeMessage, claudeStub, type ClaudeMessage } from '@sp/integrations/fixtures/claude';

import type { RecordedAnswer, SetReply } from './set';

/**
 * The Claude API as `--mock` has it: `fetch` for the client's settings, which answers a reply of the
 * set with what was recorded for it. The request, the form of the answer and what is kept of it are
 * the same as in a real run, so a change that breaks one of them shows without a key.
 */
export function recordedApi(
  replies: readonly SetReply[],
  answers: readonly RecordedAnswer[],
): typeof fetch {
  const byId = new Map(answers.map((answer) => [answer.id, answer]));
  const key = (stage: unknown, subject: unknown, reply: unknown) =>
    JSON.stringify([stage, subject, reply]);
  const recorded = new Map(
    replies.map((reply) => [key(reply.stage, reply.subject, reply.text), byId.get(reply.id)]),
  );
  return claudeStub(({ body }) => {
    const asked = (body.messages as { content: string }[])[0]?.content ?? '{}';
    const { stage, subject, reply, ...more } = JSON.parse(asked) as Record<string, unknown>;
    const answer = recorded.get(key(stage, subject, reply));
    // Nothing else about a person may be sent (plan 11.3 step 3).
    if (!answer || Object.keys(more).length > 0) {
      return { status: 400, type: 'invalid_request_error' };
    }
    return asMessage(answer);
  }).fetch;
}

/** How the API ends an answer that cannot be read. */
const UNANSWERED = {
  refused: { content: [], stop_reason: 'refusal' },
  cut_off: { content: [], stop_reason: 'max_tokens' },
  unreadable: { content: [] },
} as const satisfies Record<string, Partial<ClaudeMessage>>;

const asMessage = (answer: RecordedAnswer): ClaudeMessage =>
  'answer' in answer
    ? claudeMessage(JSON.stringify(answer.answer), { model: answer.model })
    : claudeMessage('', { model: answer.model, ...UNANSWERED[answer.unanswered] });
