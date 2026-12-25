import type Anthropic from '@anthropic-ai/sdk';
import { terms } from '@sp/config';
import type { ReplyClassification } from '@sp/domain';

/**
 * Answers of the Claude API for the tests, which run without a key. They are written by hand from
 * the shapes the API documents, and typed as the SDK's own message, so a change there fails the
 * type check. Nothing in production reads them.
 */
export type ClaudeMessage = Anthropic.Beta.Messages.BetaMessage;

/** A model that the API asks when ours declines, in its documented examples. */
export const FALLBACK_MODEL = 'claude-opus-4-8';

/** What the model writes into the form: anything, because that is what is tested. */
export type SaidAboutReply = { [K in keyof ReplyClassification]?: unknown };

/** The form as the model fills it in for an ordinary reply. */
export const sorted = (said: SaidAboutReply = {}): string =>
  JSON.stringify({
    summary: 'Wants to join and asks for the link.',
    channel_urls: [],
    question_topics: ['joining'],
    category: 'interested',
    confidence: 'high',
    needs_human: false,
    ...said,
  });

/** The form of a draft (`answer-drafter.ts`), as the model fills it in for an ordinary question. */
export const drafted = (said: Record<string, unknown> = {}): string =>
  JSON.stringify({
    answers_used: ['A1'],
    not_covered: '',
    draft: 'You get {{creator_share}} of each sale after sales tax and card fees.',
    confidence: 'high',
    needs_human: false,
    ...said,
  });

/** The form of `channel-reader.ts`, as the model fills it in for a reply that names a channel. */
export const named = (said: Record<string, unknown> = {}): string =>
  JSON.stringify({
    platform: 'twitch',
    name: 'maya_plays',
    confidence: 'high',
    needs_human: false,
    ...said,
  });

/** The form of `assistant.ts`, as the model fills it in for an ordinary question. */
export const helped = (said: Record<string, unknown> = {}): string =>
  JSON.stringify({
    outcome: 'answered',
    reason: 'none',
    sections: ['refunds#when-you-get-a-refund'],
    answer: 'You can get a refund if you ask within 14 days and have played for less than 2 hours.',
    flow: 'refund',
    topic: 'refunds',
    order: 0,
    confidence: 'high',
    needs_human: false,
    ...said,
  });

/** A turn in which the model looks something up, once for each call. */
export const lookingUp = (
  ...calls: readonly { name: string; input?: Record<string, unknown> }[]
): ClaudeMessage =>
  claudeMessage('', {
    content: [
      { type: 'thinking', thinking: '', signature: 'EqQBCkYIBxgCKkDfixture' },
      ...calls.map(({ name, input = {} }, i) => ({
        ...{ type: 'tool_use' as const, id: `toolu_0${i + 1}Fixture`, name, input },
        caller: { type: 'direct' as const },
      })),
    ],
    stop_reason: 'tool_use',
  });

/** A whole answer. The first one after a pause writes the cache, and the next ones read it. */
export function claudeMessage(text: string, changes: Partial<ClaudeMessage> = {}): ClaudeMessage {
  return {
    id: 'msg_01Fixture',
    type: 'message',
    role: 'assistant',
    model: terms.ai_model,
    content: [{ type: 'text', text, citations: null }],
    container: null,
    context_management: null,
    diagnostics: null,
    stop_reason: 'end_turn',
    stop_sequence: null,
    stop_details: null,
    usage: {
      input_tokens: 96,
      output_tokens: 141,
      cache_read_input_tokens: 1_180,
      cache_creation_input_tokens: 0,
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
      output_tokens_details: { thinking_tokens: 58 },
      iterations: null,
      fallback_credit: null,
      inference_geo: 'global',
      server_tool_use: null,
      service_tier: 'standard',
      speed: 'standard',
    },
    ...changes,
  };
}

const usage = claudeMessage('').usage;
const iteration = {
  input_tokens: 96,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 1_180,
  cache_creation: null,
};
const declined = (category: 'cyber' | 'general_harms') => ({
  stop_reason: 'refusal' as const,
  stop_details: {
    type: 'refusal' as const,
    category,
    explanation: 'This request was declined by our safety systems.',
    recommended_model: null,
    fallback_credit_token: null,
    fallback_has_prefill_claim: null,
    resumption: null,
  },
});
const handover = {
  type: 'fallback' as const,
  from: { model: terms.ai_model },
  to: { model: FALLBACK_MODEL },
  trigger: { type: 'refusal' as const, category: 'cyber' as const },
};

/** Every way a call can end. */
export const CLAUDE_ANSWERS = {
  answered: claudeMessage(sorted()),
  /** Thinking is never shown, but its empty block is there. */
  thoughtFirst: claudeMessage('', {
    content: [
      { type: 'thinking', thinking: '', signature: 'EqQBCkYIBxgCKkDfixture' },
      { type: 'text', text: sorted(), citations: null },
    ],
  }),
  needsHuman: claudeMessage(
    sorted({ category: 'question', needs_human: true, summary: 'Is 15 and asks how to join.' }),
  ),
  lowConfidence: claudeMessage(
    sorted({ category: 'other', confidence: 'low', summary: 'One word, meaning unclear.' }),
  ),
  /** Declined before a word was written, and no other model took it. */
  refused: claudeMessage('', { content: [], ...declined('general_harms') }),
  /** Every model declined. */
  allRefused: claudeMessage('', {
    model: FALLBACK_MODEL,
    content: [handover],
    ...declined('cyber'),
    usage: {
      ...usage,
      iterations: [
        { ...iteration, type: 'message', model: terms.ai_model, output_tokens: 0 },
        { ...iteration, type: 'fallback_message', model: FALLBACK_MODEL, output_tokens: 0 },
      ],
    },
  }),
  /** Declined partway: what stands there looks like an answer, and is none. */
  refusedPartway: claudeMessage(sorted(), declined('general_harms')),
  /** Ours declined and the model that the API recommends answered. */
  fallbackAnswered: claudeMessage('', {
    model: FALLBACK_MODEL,
    content: [handover, { type: 'text', text: sorted(), citations: null }],
    usage: {
      ...usage,
      iterations: [
        { ...iteration, type: 'message', model: terms.ai_model, output_tokens: 0 },
        { ...iteration, type: 'fallback_message', model: FALLBACK_MODEL, output_tokens: 141 },
      ],
    },
  }),
  cutOff: claudeMessage(sorted().slice(0, 60), { stop_reason: 'max_tokens' }),
  /** Cut off just after the last brace: complete to look at, and still not to be used. */
  cutOffWhole: claudeMessage(sorted(), { stop_reason: 'max_tokens' }),
  noRoom: claudeMessage('', { content: [], stop_reason: 'model_context_window_exceeded' }),
  notEnforced: claudeMessage(sorted({ category: 'spam' }), {
    stop_reason: 'schema_enforcement_failed',
  }),
  wrongForm: claudeMessage(sorted({ category: 'spam' })),
  missingField: claudeMessage(JSON.stringify({ category: 'interested' })),
  notJson: claudeMessage('I would sort this reply as interested.'),
  noText: claudeMessage('', { content: [] }),
  /** The API does not promise the case of the choices. */
  otherCase: claudeMessage(
    sorted({ category: 'Interested', confidence: 'HIGH', question_topics: ['Joining'] }),
  ),
} satisfies Record<string, ClaudeMessage>;

export type StubAnswer = ClaudeMessage | { status: number; type: string } | 'no connection';

export interface StubRequest {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

/**
 * Stands in for the API: `fetch` for the client's settings, and what it was asked. An error's body
 * quotes the request, as the API's messages can.
 */
export function claudeStub(answer: StubAnswer | ((request: StubRequest) => StubAnswer)) {
  const requests: StubRequest[] = [];
  const fetch = (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    if (typeof init.body !== 'string') throw new TypeError('a JSON body is expected');
    const request: StubRequest = {
      url: input instanceof Request ? input.url : input.toString(),
      headers: new Headers(init.headers),
      body: JSON.parse(init.body) as Record<string, unknown>,
    };
    requests.push(request);
    const given = typeof answer === 'function' ? answer(request) : answer;
    if (given === 'no connection') return Promise.reject(new TypeError(`fetch ${init.body}`));
    const headers = { 'request-id': `req_${requests.length}`, 'retry-after-ms': '1' };
    if ('id' in given) return Promise.resolve(Response.json(given, { headers }));
    const error = { type: given.type, message: `refused: ${init.body}` };
    return Promise.resolve(
      Response.json({ type: 'error', error }, { status: given.status, headers }),
    );
  };
  return { fetch, requests };
}
