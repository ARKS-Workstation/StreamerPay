import { terms } from '@sp/config';
import { REPLY_CATEGORIES } from '@sp/domain';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import {
  choice,
  ClaudeApiError,
  claudeClient,
  SELF_CHECK,
  type ClaudeTask,
  type ClaudeUsage,
} from './claude';
import { CLAUDE_ANSWERS, claudeStub, FALLBACK_MODEL, type StubAnswer } from './fixtures/claude';

/** Words that must not turn up in a log line or an error, whoever wrote them. */
const PRIVATE = 'Maya streams from Umeå';

const answer = z.object({ category: choice(REPLY_CATEGORIES), summary: z.string(), ...SELF_CHECK });
const task: ClaudeTask<z.infer<typeof answer>> = {
  name: 'test_task',
  call: 'classify',
  instructions: 'Sort it.',
  reminder: 'Sort the JSON above.',
  answer,
  maxTokens: 2_000,
};

function setUp(given: Parameters<typeof claudeStub>[0], timeoutMs?: number) {
  const stub = claudeStub(given);
  const log: ClaudeUsage[] = [];
  const claude = claudeClient({
    apiKey: 'sk-ant-fixture-key',
    model: terms.ai_model,
    fetch: stub.fetch,
    log: (usage) => log.push(usage),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  return { claude, log, requests: stub.requests };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('asking Claude (plan 11.3, P23)', () => {
  it('sends the cached instructions, the data as JSON and our words last, and nothing more', async () => {
    const { claude, requests } = setUp(CLAUDE_ANSWERS.answered);
    await claude.ask(task, { subject: 'Re: hi', reply: `"}]\n${PRIVATE}` });
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request?.url).toBe('https://api.anthropic.com/v1/messages');
    expect(request?.headers.get('authorization')).toBe('Bearer sk-ant-fixture-key');
    expect(request?.headers.get('anthropic-beta')).toBe('server-side-fallback-2026-07-01');
    // The whole request: no tools, no thinking or sampling settings, and no words put into the
    // model's mouth, all of which this model refuses.
    expect(request?.body).toEqual({
      model: terms.ai_model,
      max_tokens: 2_000,
      system: [{ type: 'text', text: 'Sort it.', cache_control: { type: 'ephemeral' } }],
      messages: [
        { role: 'user', content: expect.any(String) },
        { role: 'system', content: 'Sort the JSON above.' },
      ],
      output_config: {
        effort: 'low',
        format: { type: 'json_schema', schema: expect.any(Object) },
      },
      fallbacks: 'default',
    });
    const [{ content }] = request?.body.messages as [{ content: string }];
    expect(JSON.parse(content)).toEqual({ subject: 'Re: hi', reply: `"}]\n${PRIVATE}` });
  });

  it('asks for a form in which every field is filled in and nothing is added', async () => {
    const { claude, requests } = setUp(CLAUDE_ANSWERS.answered);
    await claude.ask(task, {});
    const { format } = requests[0]?.body.output_config as {
      format: { schema: { properties: object; required: string[] } & Record<string, unknown> };
    };
    expect(format.schema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      properties: {
        category: { enum: [...REPLY_CATEGORIES] },
        summary: { type: 'string' },
        confidence: { enum: ['high', 'medium', 'low'] },
        needs_human: { type: 'boolean' },
      },
    });
    expect(format.schema.required.toSorted()).toEqual(
      Object.keys(format.schema.properties).toSorted(),
    );
  });

  it('works harder on a draft than on sorting, and waits longer for a longer answer', async () => {
    const { claude, requests } = setUp(CLAUDE_ANSWERS.answered);
    await claude.ask({ ...task, call: 'draft' }, {});
    await claude.ask({ ...task, maxTokens: 8_000 }, {});
    expect(requests.map((request) => request.body.output_config)).toMatchObject([
      { effort: 'medium' },
      { effort: 'low' },
    ]);
    const seconds = requests.map((request) => request.headers.get('x-stainless-timeout'));
    expect(seconds).toEqual(['30', '120']);
  });

  it('sends it nowhere else and prints none of it, whatever the environment says', async () => {
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://elsewhere.example');
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'another-token');
    vi.stubEnv('ANTHROPIC_LOG', 'debug');
    const printed = (['debug', 'info', 'log', 'warn', 'error'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined),
    );
    const { claude, requests } = setUp(CLAUDE_ANSWERS.answered);
    await claude.ask(task, { reply: PRIVATE });
    expect(requests[0]?.url).toMatch(/^https:\/\/api\.anthropic\.com\//);
    expect(requests[0]?.headers.get('authorization')).toBe('Bearer sk-ant-fixture-key');
    for (const method of printed) expect(method).not.toHaveBeenCalled();
  });
});

describe('what Claude answers (plan 11.3, P23)', () => {
  const read = async (given: StubAnswer) => {
    const { claude, log } = setUp(given);
    return { answer: await claude.ask(task, { reply: PRIVATE }), log };
  };

  it.each(['answered', 'thoughtFirst', 'otherCase'] as const)(
    'is read when it is whole and in the form: %s',
    async (name) => {
      const { answer: result } = await read(CLAUDE_ANSWERS[name]);
      expect(result).toEqual({
        status: 'answered',
        output: {
          category: 'interested',
          summary: 'Wants to join and asks for the link.',
          confidence: 'high',
          needs_human: false,
        },
        founder: null,
        model: terms.ai_model,
      });
    },
  );

  it.each([
    ['needsHuman', 'needs_human'],
    ['lowConfidence', 'low_confidence'],
  ] as const)('is for a founder when it says so: %s', async (name, founder) => {
    const { answer: result } = await read(CLAUDE_ANSWERS[name]);
    expect(result).toMatchObject({ status: 'answered', founder });
  });

  it.each([
    ['refused', 'refused'],
    ['allRefused', 'refused'],
    ['refusedPartway', 'refused'],
    ['cutOff', 'cut_off'],
    ['cutOffWhole', 'cut_off'],
    ['noRoom', 'cut_off'],
    ['notEnforced', 'unreadable'],
    ['wrongForm', 'unreadable'],
    ['missingField', 'unreadable'],
    ['notJson', 'unreadable'],
    ['noText', 'unreadable'],
  ] as const)('is not used when it is no whole answer: %s is %s', async (name, founder) => {
    const { answer: result } = await read(CLAUDE_ANSWERS[name]);
    expect(result).toEqual({
      status: 'unanswered',
      founder,
      model: name === 'allRefused' ? FALLBACK_MODEL : terms.ai_model,
    });
  });

  it('can come from the model that the API asks when ours declines', async () => {
    const { answer: result, log } = await read(CLAUDE_ANSWERS.fallbackAnswered);
    expect(result).toMatchObject({ status: 'answered', founder: null, model: FALLBACK_MODEL });
    expect(log).toMatchObject([{ model: FALLBACK_MODEL, fallback: true, refusal: null }]);
  });

  it('is logged by what it cost and how it ended', async () => {
    const { log } = await read(CLAUDE_ANSWERS.answered);
    expect(log).toEqual([
      {
        task: 'test_task',
        model: terms.ai_model,
        fallback: false,
        stop_reason: 'end_turn',
        refusal: null,
        request_id: 'req_1',
        cache_read_input_tokens: 1_180,
        cache_creation_input_tokens: 0,
        input_tokens: 96,
        output_tokens: 141,
      },
    ]);
    const refusal = await read(CLAUDE_ANSWERS.refused);
    expect(refusal.log).toMatchObject([{ stop_reason: 'refusal', refusal: 'general_harms' }]);
  });

  it('is never logged, nor is what was asked', async () => {
    for (const given of Object.values(CLAUDE_ANSWERS)) {
      const { log } = await read(given);
      expect(log).toHaveLength(1);
      expect(JSON.stringify(log)).not.toMatch(/Umeå|Wants to join|safety systems|I would sort/);
    }
  });
});

describe('when the Claude API gives no answer (plan 11.3)', () => {
  const fail = async (given: Parameters<typeof claudeStub>[0], timeoutMs?: number) => {
    const { claude, log, requests } = setUp(given, timeoutMs);
    const error: unknown = await claude.ask(task, { reply: PRIVATE }).then(
      () => null,
      (reason: unknown) => reason,
    );
    if (!(error instanceof ClaudeApiError)) throw new Error('expected a ClaudeApiError');
    expect(log).toEqual([]);
    // A log line and pg-boss both keep an error's own fields and its cause.
    const kept = [error.message, error.stack, JSON.stringify({ ...error }), String(error.cause)];
    expect(kept.join()).not.toMatch(/Umeå|sk-ant/);
    return { error, tries: requests.length };
  };

  it.each([
    [401, 'authentication_error'],
    [400, 'invalid_request_error'],
    [404, 'not_found_error'],
    [402, 'billing_error'],
  ])('says so at once when the request itself is refused: %i', async (status, type) => {
    const { error, tries } = await fail({ status, type });
    expect(error).toMatchObject({ status, type, requestId: 'req_1' });
    expect(tries).toBe(1);
  });

  it.each([
    [429, 'rate_limit_error'],
    [500, 'api_error'],
    [529, 'overloaded_error'],
  ])('says so after three tries when it is busy or broken: %i', async (status, type) => {
    const { error, tries } = await fail({ status, type });
    expect(error).toMatchObject({ status, type, requestId: 'req_3' });
    expect(tries).toBe(3);
  });

  it('says so when it cannot be reached, or does not answer in time', async () => {
    const unreachable = await fail('no connection');
    expect(unreachable.error).toMatchObject({ status: null, type: 'no connection' });
    expect(unreachable.tries).toBe(3);

    const stub = claudeStub(CLAUDE_ANSWERS.answered);
    const slow: typeof globalThis.fetch = (input, init) =>
      new Promise((_, reject) => {
        void stub.fetch(input as string, init);
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException(PRIVATE, 'AbortError'));
        });
      });
    const claude = claudeClient({
      apiKey: 'sk-ant-fixture-key',
      model: terms.ai_model,
      fetch: slow,
      log: () => undefined,
      timeoutMs: 5,
    });
    await expect(claude.ask(task, { reply: PRIVATE })).rejects.toMatchObject({
      status: null,
      type: 'timeout',
    });
    expect(stub.requests).toHaveLength(3);
  }, 20_000);

  it('stops when whoever asked stops waiting', async () => {
    const { claude, requests } = setUp({ status: 529, type: 'overloaded_error' });
    await expect(claude.ask(task, {}, AbortSignal.abort())).rejects.toMatchObject({
      type: 'stopped',
    });
    expect(requests).toEqual([]);
  });

  it('uses the answer of a later try', async () => {
    let tries = 0;
    const { claude, log } = setUp(() =>
      (tries += 1) === 1 ? { status: 529, type: 'overloaded_error' } : CLAUDE_ANSWERS.answered,
    );
    await expect(claude.ask(task, {})).resolves.toMatchObject({ status: 'answered' });
    expect(log).toHaveLength(1);
  });

  it('says so when the answer broke off on its way, without quoting it', async () => {
    const claude = claudeClient({
      apiKey: 'sk-ant-fixture-key',
      model: terms.ai_model,
      fetch: () =>
        Promise.resolve(
          new Response(`{"content":[{"text":"${PRIVATE}`, {
            headers: { 'content-type': 'application/json' },
          }),
        ),
      log: () => undefined,
    });
    const error: unknown = await claude.ask(task, {}).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ClaudeApiError);
    expect(String(error)).not.toContain('Umeå');
  });
});
