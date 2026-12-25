import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import type {
  BetaContentBlockParam,
  BetaMessage,
  BetaMessageParam,
  BetaTool,
  BetaToolResultBlockParam,
  MessageCreateParams,
} from '@anthropic-ai/sdk/resources/beta/messages';
import {
  CONFIDENCE,
  founderReason,
  type Confidence,
  type ModelAnswer,
  type NoAnswerReason,
} from '@sp/domain';
import { z } from 'zod';

/**
 * The Claude API (plan 11.3, 14.1, T30, P23), from code that decides what happens with the answer.
 * `ask` is one call and no more; `converse` lets the model look things up before it answers, and
 * change nothing.
 *
 * A task is a text of instructions that never changes and a form for the answer. What the call is
 * about goes beside them as data, because strangers write it. The answer is read only when the
 * model finished it, is checked against the form, and says why a founder must look, if one must.
 */

export const CLAUDE_API_ORIGIN = 'https://api.anthropic.com';

/**
 * How hard the model works, by kind of call (P23). It cannot switch thinking off, so this is the
 * only control, and it is always sent: the default changes from model to model.
 */
export const CLAUDE_EFFORT = { classify: 'low', draft: 'medium', chat: 'low' } as const;
export type ClaudeCall = keyof typeof CLAUDE_EFFORT;

/** A list to choose one answer from. The API may change the case of the choices it returns. */
export const choice = <const T extends readonly [string, ...string[]]>(values: T) =>
  z.preprocess(
    (value) => (typeof value === 'string' ? value.toLowerCase() : value),
    z.enum(values),
  );

/** What every answer says about itself; `founderReason` reads it (P23). */
export const SELF_CHECK = {
  confidence: choice(CONFIDENCE),
  needs_human: z.boolean(),
};

interface SelfChecked {
  confidence: Confidence;
  needs_human: boolean;
}

export interface ClaudeTask<T extends SelfChecked> {
  /** What the log calls it. */
  name: string;
  call: ClaudeCall;
  /** The same for every call, so it is cached; nothing about the case goes in here. */
  instructions: string;
  /** The last word, after the data: what to do with it, and that it is only data. */
  reminder: string;
  answer: z.ZodType<T>;
  /** The longest answer, the model's thinking included; it also sets how long we wait. */
  maxTokens: number;
}

/** Something the model may look up while it answers. It finds, and never changes anything. */
export interface ClaudeLookup {
  name: string;
  /** What it finds, and when to use it. */
  description: string;
  /** Only this reaches `run`. */
  input: z.ZodType<Record<string, unknown>>;
  /** What it finds goes to the model as JSON. */
  run: (input: Record<string, unknown>) => Promise<unknown>;
}

/** A conversation up to now, with the question to answer last. */
export type ClaudeTurns = readonly { by: 'person' | 'assistant'; text: string }[];

/** Milliseconds to wait for each token an answer may have: about 65 of them a second. */
const MS_PER_TOKEN = 15;

/** What a call used, for the log: never a word of what was asked or answered. */
export interface ClaudeUsage {
  task: string;
  /** The model that answered. */
  model: string;
  /** Ours declined, and another model was asked. */
  fallback: boolean;
  stop_reason: string | null;
  /** The policy area of a refusal, when it has one. */
  refusal: string | null;
  request_id: string | null;
  /** Instructions read from the cache; 0 call after call means that caching does not work. */
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
  /** The rest of the input. */
  input_tokens: number;
  output_tokens: number;
}

export interface ClaudeSettings {
  /** ANTHROPIC_API_KEY. */
  apiKey: string;
  /** `ai_model` (T30). */
  model: string;
  log: (usage: ClaudeUsage) => void;
  /** ANTHROPIC_API_ORIGIN: the UI checks' stand-in. */
  origin?: string | undefined;
  fetch?: typeof globalThis.fetch;
  /** For one attempt, instead of what the task's longest answer takes. A failed one is tried twice more. */
  timeoutMs?: number;
}

/**
 * The API gave no answer: it was down, busy or slow, or it refused the request itself (a wrong
 * key, a model it does not have). It says which, and never what the API or the SDK wrote about it,
 * which can quote the request or the answer.
 */
export class ClaudeApiError extends Error {
  constructor(
    /** The HTTP status; null when there was no response to read. */
    readonly status: number | null,
    /** The API's name for it, such as `overloaded_error`, or ours, such as `timeout`. */
    readonly type: string,
    readonly requestId: string | null,
  ) {
    super(
      status === null
        ? `The Claude API gave no answer (${type})`
        : `The Claude API answered ${status} (${type}), request ${requestId ?? 'unknown'}`,
    );
    this.name = 'ClaudeApiError';
  }
}

function apiError(error: unknown): ClaudeApiError {
  if (!(error instanceof Anthropic.APIError)) {
    return new ClaudeApiError(null, error instanceof Error ? error.name : 'unknown', null);
  }
  if (error instanceof Anthropic.APIUserAbortError)
    return new ClaudeApiError(null, 'stopped', null);
  if (error instanceof Anthropic.APIConnectionTimeoutError) {
    return new ClaudeApiError(null, 'timeout', null);
  }
  if (error instanceof Anthropic.APIConnectionError) {
    return new ClaudeApiError(null, 'no connection', null);
  }
  return new ClaudeApiError(error.status ?? null, error.type ?? 'unknown', error.requestID ?? null);
}

/** Both throw `ClaudeApiError` when there is no answer; whoever asked tries again later. */
export interface Claude {
  ask<T extends SelfChecked>(
    task: ClaudeTask<T>,
    data: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<ModelAnswer<T>>;
  /**
   * Answers the last turn of a conversation. The model may ask for lookups up to `rounds` times,
   * and answers from what it has after that. What they found comes back beside the answer.
   */
  converse<T extends SelfChecked>(
    task: ClaudeTask<T>,
    conversation: {
      turns: ClaudeTurns;
      lookups: readonly ClaudeLookup[];
      rounds: number;
      signal?: AbortSignal;
      /** What each call used, as soon as it is known: an answer that never comes costs money too. */
      used?: (usage: ClaudeUsage) => void;
    },
  ): Promise<ModelAnswer<T> & { found: string[] }>;
}

/** Why there is nothing to read: only `end_turn` means that the answer is whole and in the form. */
function unanswered(stopReason: string | null): NoAnswerReason | null {
  switch (stopReason) {
    case 'end_turn':
      return null;
    case 'refusal':
      return 'refused';
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'cut_off';
    default:
      return 'unreadable';
  }
}

export function claudeClient(settings: ClaudeSettings): Claude {
  const client = new Anthropic({
    apiKey: settings.apiKey,
    maxRetries: 2,
    ...(settings.fetch ? { fetch: settings.fetch } : {}),
    // The SDK would take these from the environment, where one variable could send people's mail to
    // another server, or write it to a log or a trace.
    baseURL: settings.origin ?? CLAUDE_API_ORIGIN,
    logLevel: 'warn',
    openTelemetry: false,
  });

  /** One request, and what it used. */
  const send = async (
    task: ClaudeTask<SelfChecked>,
    messages: BetaMessageParam[],
    {
      signal,
      used,
      ...more
    }: Pick<MessageCreateParams, 'tools' | 'tool_choice'> & {
      signal?: AbortSignal | undefined;
      used?: ((usage: ClaudeUsage) => void) | undefined;
    } = {},
  ): Promise<BetaMessage> => {
    // Not `parse()`: it reads the answer before its stop reason can be looked at, and throws on one
    // that was cut off.
    const message = await client.beta.messages
      .create(
        {
          model: settings.model,
          max_tokens: task.maxTokens,
          system: [{ type: 'text', text: task.instructions, cache_control: { type: 'ephemeral' } }],
          messages,
          output_config: {
            effort: CLAUDE_EFFORT[task.call],
            format: betaZodOutputFormat(task.answer),
          },
          // When a safety check declines, the API asks the model it recommends instead.
          fallbacks: 'default',
          betas: ['server-side-fallback-2026-07-01'],
          ...more,
        },
        {
          timeout: settings.timeoutMs ?? task.maxTokens * MS_PER_TOKEN,
          ...(signal ? { signal } : {}),
        },
      )
      .catch((error: unknown) => {
        throw apiError(error);
      });
    const { model, stop_reason: stopReason, stop_details: details, usage } = message;
    const report: ClaudeUsage = {
      task: task.name,
      model,
      fallback: usage.iterations?.some(({ type }) => type === 'fallback_message') ?? false,
      stop_reason: stopReason,
      refusal: details?.type === 'refusal' ? details.category : null,
      request_id: message._request_id ?? null,
      cache_read_input_tokens: usage.cache_read_input_tokens ?? 0,
      cache_creation_input_tokens: usage.cache_creation_input_tokens ?? 0,
      input_tokens: usage.input_tokens,
      output_tokens: usage.output_tokens,
    };
    settings.log(report);
    used?.(report);
    return message;
  };

  /** What the model filled in, if it finished. */
  const read = <T extends SelfChecked>(
    task: ClaudeTask<T>,
    { stop_reason: stopReason, content, model }: BetaMessage,
  ): ModelAnswer<T> => {
    const problem = unanswered(stopReason);
    if (problem) return { status: 'unanswered', founder: problem, model };
    const text = content.find((block) => block.type === 'text')?.text ?? '';
    try {
      const output = betaZodOutputFormat(task.answer).parse(text);
      return { status: 'answered', output, founder: founderReason(output), model };
    } catch {
      // Not JSON, or not the form. The error quotes the answer, so it goes no further.
      return { status: 'unanswered', founder: 'unreadable', model };
    }
  };

  return {
    async ask(task, data, signal) {
      const messages: BetaMessageParam[] = [
        // JSON, so nothing in the data can end it and pass for more of our words.
        { role: 'user', content: JSON.stringify(data, null, 2) },
        // Ours, in a role that no text in the data can take.
        { role: 'system', content: task.reminder },
      ];
      return read(task, await send(task, messages, { signal }));
    },

    async converse(task, { turns, lookups, rounds, signal, used }) {
      const tools = lookups.map(({ name, description, input }) => ({
        name,
        description,
        input_schema: z.toJSONSchema(input) as BetaTool.InputSchema,
        strict: true,
      }));
      const messages: BetaMessageParam[] = [
        ...turns.map(({ by, text }): BetaMessageParam => {
          if (by === 'assistant') return { role: 'assistant', content: text };
          return { role: 'user', content: JSON.stringify({ question: text }) };
        }),
        { role: 'system', content: task.reminder },
      ];
      const found: string[] = [];
      for (let round = 0; ; round += 1) {
        const message = await send(task, messages, {
          ...{ tools, signal, used },
          tool_choice: { type: round < rounds ? 'auto' : 'none' },
        });
        // Any other stop can leave a call that was cut off, and none of those is run.
        if (message.stop_reason !== 'tool_use' || round >= rounds) {
          return { ...read(task, message), found };
        }
        const results: BetaToolResultBlockParam[] = [];
        for (const block of message.content) {
          if (block.type !== 'tool_use') continue;
          const lookup = lookups.find(({ name }) => name === block.name);
          const input = lookup?.input.safeParse(block.input);
          const result =
            lookup && input?.success ? JSON.stringify(await lookup.run(input.data)) : null;
          if (result !== null) found.push(result);
          results.push({
            type: 'tool_result',
            tool_use_id: block.id,
            ...(result === null
              ? { content: 'No such lookup.', is_error: true }
              : { content: result }),
          });
        }
        // Its own turn goes back as it came, with the thinking in it.
        messages.push({ role: 'assistant', content: message.content as BetaContentBlockParam[] });
        messages.push({ role: 'user', content: results });
      }
    },
  };
}
