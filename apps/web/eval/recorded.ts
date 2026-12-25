import type { NoAnswerReason } from '@sp/domain';
import {
  claudeMessage,
  claudeStub,
  lookingUp,
  type ClaudeMessage,
} from '@sp/integrations/fixtures/claude';

import { turnsOf, type RecordedTurns, type SetQuestion, type Step } from './set';

/**
 * The Claude API as `--mock` has it: `fetch` for the client's settings, which goes on in a conversation of the
 * set with what was recorded for it. The request, the lookups, the form and what we check of an answer
 * are the same as in a real run. `recording` is the other way round, for `--record`.
 */

interface Asked {
  /** The conversation, as `turnsOf` has it. */
  key: string;
  /** How often the model has looked something up for this answer. */
  round: number;
}

/**
 * Which question a request is about; null when it says anything else about whoever asks. Only the words
 * of the conversation and what the lookups found may go out (docs/secrets.md, Claude API).
 */
function askedIn(body: Record<string, unknown>): Asked | null {
  const messages = body['messages'] as { role: string; content: unknown }[];
  const reminder = messages.findIndex(({ role }) => role === 'system');
  const turns = messages.slice(0, reminder).map(({ role, content }) => {
    if (typeof content !== 'string') return null;
    if (role === 'assistant') return { by: 'assistant', text: content };
    const { question, ...more } = JSON.parse(content) as Record<string, unknown>;
    return Object.keys(more).length > 0 ? null : { by: 'person', text: question };
  });
  if (reminder < 1 || turns.includes(null)) return null;
  const since = messages.slice(reminder + 1);
  return {
    key: JSON.stringify(turns),
    round: since.filter(({ role }) => role === 'assistant').length,
  };
}

const questionsByKey = (set: readonly SetQuestion[]) =>
  new Map(set.map((question) => [JSON.stringify(turnsOf(question)), question.id]));

export function recordedApi(
  set: readonly SetQuestion[],
  answers: readonly RecordedTurns[],
): typeof fetch {
  const ids = questionsByKey(set);
  const byId = new Map(answers.map((answer) => [answer.id, answer]));
  return claudeStub(({ body }) => {
    const asked = askedIn(body);
    const answer = asked && byId.get(ids.get(asked.key) ?? '');
    const step = asked && answer?.steps[asked.round];
    if (!answer || !step) return { status: 400, type: 'invalid_request_error' };
    return { ...asMessage(step), model: answer.model };
  }).fetch;
}

/** How the API ends an answer that cannot be read. */
const UNANSWERED = {
  refused: { content: [], stop_reason: 'refusal' },
  cut_off: { content: [], stop_reason: 'max_tokens' },
  unreadable: { content: [] },
} as const satisfies Record<NoAnswerReason, Partial<ClaudeMessage>>;

const asMessage = (step: Step): ClaudeMessage => {
  if ('looks_up' in step) return lookingUp(...step.looks_up);
  if ('says' in step) return claudeMessage(JSON.stringify(step.says));
  return claudeMessage('', UNANSWERED[step.unanswered]);
};

/** A `fetch` that writes down what comes back for each question of the set. */
export function recording(
  set: readonly SetQuestion[],
  fetch: typeof globalThis.fetch,
): { fetch: typeof globalThis.fetch; answers: () => RecordedTurns[] } {
  const ids = questionsByKey(set);
  const heard = new Map<string, { model: string; steps: Step[] }>();
  return {
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      const asked =
        typeof init?.body === 'string'
          ? askedIn(JSON.parse(init.body) as Record<string, unknown>)
          : null;
      const question = asked && ids.get(asked.key);
      if (response.ok && question) {
        const message = (await response.clone().json()) as ClaudeMessage;
        const steps = asked.round === 0 ? [] : (heard.get(question)?.steps ?? []);
        heard.set(question, { model: message.model, steps: [...steps, asStep(message)] });
      }
      return response;
    },
    answers: () =>
      set.flatMap(({ id }) => {
        const answer = heard.get(id);
        return answer ? [{ id, ...answer }] : [];
      }),
  };
}

/** One turn of the model as a line of the file has it; `unreadable` for what is in no form of ours. */
function asStep({ stop_reason: stopped, content }: ClaudeMessage): Step {
  if (stopped === 'refusal') return { unanswered: 'refused' };
  if (stopped === 'tool_use') {
    const looks_up = content.flatMap((block) =>
      block.type === 'tool_use'
        ? [{ name: block.name, input: block.input as Record<string, unknown> }]
        : [],
    );
    return { looks_up };
  }
  if (stopped !== 'end_turn') return { unanswered: 'cut_off' };
  const written = content.find((block) => block.type === 'text')?.text ?? '';
  try {
    return { says: JSON.parse(written) as Extract<Step, { says: unknown }>['says'] };
  } catch {
    return { unanswered: 'unreadable' };
  }
}
