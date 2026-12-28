import { randomUUID } from 'node:crypto';

import { ASSISTANT, terms } from '@sp/config';
import {
  closeAccount,
  createRateLimiter,
  createSessionStore,
  issueConsoleInvite,
  migrate,
  openQueueItems,
  setSwitch,
  type RateLimiter,
  type SessionStore,
  type SwitchReader,
} from '@sp/db';
import { seedOrder } from '@sp/db/fixtures';
import { generateKeyEntry, parseKeyring, rateLimitHash, SESSION_COOKIE_NAME } from '@sp/domain';
import { claudeClient, helpAssistant } from '@sp/integrations';
import {
  claudeMessage,
  claudeStub,
  helped,
  lookingUp,
  type StubAnswer,
} from '@sp/integrations/fixtures/claude';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  assistantOpen,
  assistantRoute,
  assistantSections,
  assistantView,
  type AssistantDeps,
  type AssistantView,
} from './lib/assistant';
import { helpPages, helpValues } from './lib/help';
import { webLogger } from './lib/log';

const ORIGIN = 'https://streamerpay.example';
const NOW = new Date('2027-03-02T10:00:00Z');

/**
 * The AI assistant behind the help pages (plan 14.1, T66; M2.29), as the app role: what it knows,
 * what reaches Claude and what never does, and that whatever goes wrong ends at the support form.
 */
describe('the AI assistant on the site (M2.29)', () => {
  const db = useTestDatabase();
  const sealing = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
  let app: postgres.Sql;
  let sessions: SessionStore;
  const logged: string[] = [];
  let allowed = true;
  const limiter: RateLimiter = {
    check: async () => (allowed ? { allowed: true } : { allowed: false, retryAfterSeconds: 30 }),
  };
  /** The switch as it is stored, without the few seconds that a server remembers it for. */
  const switches = (): SwitchReader =>
    ({
      isPaused: async (name: string) => {
        const [row] = await db.sql<{ is_on: boolean }[]>`
          SELECT is_on FROM runtime_switches WHERE name = ${name}
        `;
        return row?.is_on !== true;
      },
    }) as SwitchReader;

  beforeAll(async () => {
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('PUBLIC_ORIGIN', ORIGIN);
    await migrate(db.url);
    app = postgres(db.url, {
      ...{ prepare: false, max: 4, onnotice: () => undefined },
      connection: { options: '-c role=sp_app' },
    });
    sessions = createSessionStore(app);
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await app.end({ timeout: 5 });
  });
  beforeEach(() => {
    logged.length = 0;
    allowed = true;
  });

  let people = 0;
  /** Somebody signed in, who bought the horror game yesterday. */
  const buyer = async ({
    email = `maya-${(people += 1)}@buyer.test`,
    at = new Date('2027-03-01T22:30:00Z'),
  } = {}) => {
    const { buyerUserId: userId, orderId } = await seedOrder(db.sql, { buyer: { email }, at });
    const { token } = await sessions.signIn({ userId, method: 'email_code', presentedToken: null });
    return { email, userId, orderId, cookie: `${SESSION_COOKIE_NAME}=${token}` };
  };

  /** The route, with a stand-in for Claude that gives these answers, one after another. */
  function setUp(given: StubAnswer[], change: Partial<AssistantDeps> = {}) {
    const { fetch, requests } = claudeStub(
      () => given[Math.min(requests.length, given.length) - 1] ?? 'no connection',
    );
    const claude = claudeClient({
      ...{ apiKey: 'sk-ant-fixture-key', model: terms.ai_model, fetch, log: () => undefined },
    });
    const route = assistantRoute(() => ({
      ...{ sql: app, sessions, limiter, sealing, switches },
      assistant: helpAssistant(claude, assistantSections()),
      clientIp: () => '203.0.113.7',
      dates: async () => ({ locale: 'en-US', timeZone: 'Europe/Stockholm', now: NOW }),
      timeZone: async () => 'Europe/Stockholm',
      clock: () => NOW,
      logger: webLogger('info', { write: (line: string) => logged.push(line) }),
      ...change,
    }));
    const post = (cookie: string | null, body: unknown) =>
      route(
        new Request(`${ORIGIN}/help/ask/send`, {
          method: 'POST',
          headers: {
            ...{ accept: 'application/json', 'content-type': 'application/json' },
            ...(cookie ? { cookie } : {}),
          },
          body: JSON.stringify(body),
        }),
      );
    const question = (text: string, thread: string | null = null, key = randomUUID()) => ({
      ...{ key, thread, question: text },
    });
    const ask = async (cookie: string, ...asked: Parameters<typeof question>) => {
      const response = await post(cookie, question(...asked));
      if (response.status !== 200) throw new Error(String(response.status));
      return (await response.json()) as AssistantView;
    };
    return { ask, post, question, requests };
  }
  const sent = (request: { body: Record<string, unknown> } | undefined) =>
    JSON.stringify(request?.body);

  it('knows every section of the help pages, with the figures of the settings', () => {
    const sections = assistantSections();
    expect(sections).toHaveLength(helpPages().flatMap((page) => page.sections).length);
    expect(new Set(sections.map(({ id }) => id)).size).toBe(sections.length);
    const text = sections.map((section) => section.text).join('\n');
    expect(text).not.toMatch(/\{\{|undefined|\[SEARCH\]|\*\*/);
    for (const value of helpValues().values()) expect(text).toContain(value);
    expect(text).toContain('a table of what each game needs');
    expect(sections.every((section) => section.text.length > 20)).toBe(true);
  });

  it('answers with links that we make, and tells Claude nothing about who asks', async () => {
    const maya = await buyer();
    const { ask, requests } = setUp([claudeMessage(helped({ flow: 'not_working' }))]);
    const view = await ask(maya.cookie, 'Can I get my money back?');
    expect(view).toEqual({
      thread: expect.any(String) as string,
      form: `/help/contact?chat=${view.thread}`,
      turns: [
        {
          question: 'Can I get my money back?',
          answer: {
            text: 'You can get a refund if you ask within 14 days and have played for less than 2 hours.',
            sources: [
              {
                ...{ page: 'Refunds', title: 'When you get a refund' },
                href: '/help/refunds#when-you-get-a-refund',
              },
            ],
            flow: { label: 'Tell us what goes wrong', href: '/help/contact/not-working' },
          },
          person: null,
        },
      ],
    });
    const body = sent(requests[0]);
    for (const secret of [maya.email, maya.userId, maya.orderId, view.thread, '203.0.113.7']) {
      expect(body).not.toContain(secret);
    }
    // Nobody waits for it, and no word of it is in the log.
    expect((await openQueueItems(app)).total).toBe(0);
    expect(logged.join('\n')).toContain('"event":"assistant.answered"');
    expect(logged.join('\n')).not.toMatch(/money back|14 days/);
  });

  it('looks up what is theirs, and says no more than it has to', async () => {
    const [maya, bo] = [await buyer(), await buyer()];
    await seedOrder(db.sql, { buyer: { userId: bo.userId }, game: 'szr', at: NOW });
    const { ask, requests } = setUp([
      lookingUp({ name: 'look_up_orders' }, { name: 'look_up_games' }),
      lookingUp(
        { name: 'check_refund', input: { order: 1 } },
        { name: 'check_refund', input: { order: 2 } },
        { name: 'check_refund', input: { order: -1 } },
      ),
      claudeMessage(helped()),
    ]);
    await ask(maya.cookie, 'Can I return the horror game? My user is someone@else.example');
    const results = (at: number) => {
      const { messages } = requests[at]?.body as { messages: { content: unknown }[] };
      const content = messages.at(-1)?.content as { content: string }[];
      return content.map((one) => JSON.parse(one.content) as unknown);
    };
    expect(results(1)).toEqual([
      // The day is theirs: half past eleven in the evening in Stockholm.
      [{ order: 1, game: 'Horror game', day: 'Mar 1', days_ago: 0, state: 'paid' }],
      [{ game: 'Horror game', copy: 'bought', state: 'works', active_on: '0 of 3 devices' }],
    ]);
    expect(results(2)).toEqual([
      {
        ...{ order: 1, game: 'Horror game' },
        rules: 'Within the limits now. They still have to ask for the refund themselves.',
      },
      { order: 2, rules: 'No such order.' },
      { order: -1, rules: 'No such order.' },
    ]);
    const all = requests.map(sent).join('\n');
    for (const secret of [maya.email, maya.orderId, bo.orderId, '29.99', '2999', 'SZR racing"']) {
      expect(all).not.toContain(secret);
    }
  });

  it('goes by the reader’s own days, and by none that their browser never named', async () => {
    const at = new Date(NOW.getTime() - (14 * 24 + 1) * 3_600_000);
    const maya = await buyer({ at });
    for (const [timeZone, rules] of [
      ['Europe/Stockholm', 'Past the limits: too long ago.'],
      [null, 'Within the limits now.'],
    ] as const) {
      const { ask, requests } = setUp(
        [lookingUp({ name: 'check_refund', input: { order: 1 } }), claudeMessage(helped())],
        { timeZone: async () => timeZone },
      );
      await ask(maya.cookie, 'Can I still get my money back?');
      expect(sent(requests[1]), String(timeZone)).toContain(rules);
    }
  });

  it('goes on in the same conversation, which nobody else can', async () => {
    const [maya, bo] = [await buyer(), await buyer()];
    const { ask, post, question, requests } = setUp([claudeMessage(helped())]);
    const { thread } = await ask(maya.cookie, 'Can I get my money back?');
    const view = await ask(maya.cookie, 'And how long do I have?', thread);
    expect(view.thread).toBe(thread);
    expect(view.turns.map((turn) => turn.question)).toEqual([
      ...['Can I get my money back?', 'And how long do I have?'],
    ]);
    const { messages } = requests[1]?.body as { messages: { role: string }[] };
    expect(messages.map(({ role }) => role)).toEqual(['user', 'assistant', 'user', 'system']);
    expect((await post(bo.cookie, question('Hm?', thread))).status).toBe(409);
    expect(requests).toHaveLength(2);
  });

  it('asks Claude once for a question that is sent twice', async () => {
    const maya = await buyer();
    const { ask, requests } = setUp([claudeMessage(helped())]);
    const key = randomUUID();
    const first = await ask(maya.cookie, 'Can I get my money back?', null, key);
    expect(await ask(maya.cookie, 'Can I get my money back?', null, key)).toEqual(first);
    expect(requests).toHaveLength(1);
  });

  it('hands over what a person has to answer, without asking Claude', async () => {
    const maya = await buyer();
    const { ask, requests } = setUp([claudeMessage(helped())]);
    const view = await ask(maya.cookie, 'My son bought this without asking');
    expect(view.turns[0]).toEqual({
      ...{ question: 'My son bought this without asking', answer: null },
      person: 'A person answers when it’s about a child.',
    });
    expect(requests).toEqual([]);
  });

  it('hands over with what the form then knows', async () => {
    const maya = await buyer();
    const { ask } = setUp([
      claudeMessage(
        helped({
          ...{ outcome: 'hand_over', reason: 'not_covered', answer: '', sections: [] },
          ...{ topic: 'activation', order: 1, flow: 'none' },
        }),
      ),
    ]);
    const { thread, turns } = await ask(maya.cookie, 'Does it work on a Steam Machine?');
    expect(turns[0]?.person).toBe('Our help pages don’t say. A person can tell you.');
    const [row] = await db.sql`
      SELECT topic, order_id, status FROM support_threads WHERE id = ${thread}
    `;
    expect(row).toEqual({ topic: 'activation', order_id: maya.orderId, status: 'open' });
  });

  it('never shows an error of Claude’s, nor one of ours: the form is there', async () => {
    const maya = await buyer();
    const none = 'The assistant can’t answer right now. A person can.';
    for (const [name, given] of [
      ['refused', claudeMessage(helped(), { stop_reason: 'refusal' })],
      ['down', { status: 529, type: 'overloaded_error' }],
      ['unreachable', 'no connection'],
    ] as [string, StubAnswer][]) {
      const view = await setUp([given]).ask(maya.cookie, 'Can I get my money back?');
      expect(view.turns[0]?.person, name).toBe(none);
    }
    // A lookup that fails, for example as the database goes away.
    const broken = {
      answer: () => Promise.reject(new Error('Can I get my money back? was the question')),
    };
    const failed = await setUp([], { assistant: broken }).ask(maya.cookie, 'Hello?');
    expect(failed.turns[0]?.person).toBe(none);
    expect(logged.join('\n')).toContain('assistant.failed');
    // What it said that it may not say is not shown, and the log says what kind it was.
    const promised = await setUp([claudeMessage(helped({ answer: 'I’ve refunded you.' }))]).ask(
      maya.cookie,
      'Refund me',
    );
    expect(promised.turns[0]).toMatchObject({
      answer: null,
      person: 'The assistant isn’t sure about this one. A person can help.',
    });
    expect(logged.at(-1)).toContain('"problems":["promise"]');
  });

  it('takes no longer than a person waits', async () => {
    const maya = await buyer();
    const slow = {
      answer: (_: unknown, __: unknown, { signal }: { signal?: AbortSignal } = {}) =>
        new Promise<never>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('too slow')));
        }),
    };
    const view = await setUp([], { assistant: slow, timeoutMs: 30 }).ask(maya.cookie, 'Hello?');
    expect(view.turns[0]?.person).toMatch(/can’t answer right now/);
  });

  it('counts what each answer cost', async () => {
    const maya = await buyer();
    const { ask } = setUp([lookingUp({ name: 'look_up_orders' }), claudeMessage(helped())]);
    const { thread } = await ask(maya.cookie, 'Where is my game?');
    const [row] = await db.sql`
      SELECT outcome, requests, cost_microcents::int AS cost, sections, flow
      FROM assistant_questions WHERE thread_id = ${thread}
    `;
    // Twice 96 tokens in, 1,180 from the cache and 141 out.
    expect(row).toEqual({
      ...{ outcome: 'answered', requests: 2, cost: 2 * (96 * 400 + 1_180 * 20 + 141 * 2_000) },
      ...{ sections: ['refunds#when-you-get-a-refund'], flow: 'refund' },
    });
  });

  it('counts a call that it stopped waiting for as an answer, and one that failed as nothing', async () => {
    const maya = await buyer();
    const costs = async (given: StubAnswer[], change: Partial<AssistantDeps> = {}) => {
      const { thread, turns } = await setUp(given, change).ask(maya.cookie, 'Hello?');
      expect(turns[0]?.person).toMatch(/can’t answer right now/);
      const [row] = await db.sql`
        SELECT q.cost_microcents::int AS cost, c.cost_microcents::int AS counted
        FROM assistant_questions q JOIN assistant_costs c ON c.question_id = q.message_id
        WHERE q.thread_id = ${thread}
      `;
      expect(row?.counted).toBe(row?.cost);
      return Number(row?.cost);
    };
    // It hears the question, and is still at it when our time is over.
    const slow = claudeClient({
      ...{ apiKey: 'sk-ant-fixture-key', model: terms.ai_model, log: () => undefined },
      fetch: (_, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('stopped')));
        }),
    });
    const assistant = helpAssistant(slow, assistantSections());
    expect(await costs([], { assistant, timeoutMs: 30 })).toBe(5_000_000);
    expect(await costs([{ status: 529, type: 'overloaded_error' }])).toBe(0);
    expect(await costs(['no connection'])).toBe(0);
  });

  it('answers as many questions a day at an address, also after the account was deleted', async () => {
    const keys = parseKeyring(generateKeyEntry(2), { min: 32, max: 64 }, 'IP_HASH_KEYS');
    const counts = createRateLimiter(app, (scope, value) => rateLimitHash(keys, scope, value));
    const byDay: RateLimiter = {
      check: async (route, ...who) =>
        route === 'assistant.day' ? counts.check(route, ...who) : { allowed: true },
    };
    const { ask, requests } = setUp([claudeMessage(helped())], { limiter: byDay });
    const maya = await buyer({ email: 'maya.returns@buyer.test' });
    for (let n = 1; n <= ASSISTANT.questionsADay; n += 1) {
      const key = randomUUID();
      const { turns } = await ask(maya.cookie, `Question ${n}`, null, key);
      expect(turns[0]?.answer).not.toBeNull();
      // Sent twice, it is one.
      await ask(maya.cookie, `Question ${n}`, null, key);
    }
    await closeAccount(app, { userId: maya.userId, scope: 'account', now: NOW });
    const again = await buyer({ email: 'maya.returns+2@buyer.test' });
    expect((await ask(again.cookie, 'One more')).turns[0]).toEqual({
      ...{ question: 'One more', answer: null },
      person: 'The assistant has answered all it can for today. A person takes it from here.',
    });
    expect(requests).toHaveLength(ASSISTANT.questionsADay);
    expect((await ask((await buyer()).cookie, 'Hi')).turns[0]?.answer).not.toBeNull();
  });

  it('refuses what is no question, and says why', async () => {
    const maya = await buyer();
    const { post, question, requests } = setUp([claudeMessage(helped())]);
    const refusal = async (response: Response) => {
      const { error } = (await response.json()) as { error: { code: string } };
      return [response.status, error.code];
    };
    expect(await refusal(await post(null, question('Hi')))).toEqual([401, 'signed_out']);
    expect(await refusal(await post(maya.cookie, question(' \u200b ')))).toEqual([422, 'no_text']);
    const long = 'x'.repeat(ASSISTANT.questionMax + 1);
    expect(await refusal(await post(maya.cookie, question(long)))).toEqual([422, 'too_long']);
    for (const body of [
      {},
      { ...question('Hi'), user: maya.userId },
      { ...question('Hi'), key: 'x' },
    ]) {
      expect(await refusal(await post(maya.cookie, body))).toEqual([400, 'invalid_request']);
    }
    allowed = false;
    expect(await refusal(await post(maya.cookie, question('Hi')))).toEqual([429, 'rate_limited']);
    expect(requests).toEqual([]);
    const [count] = await db.sql`
      SELECT count(*)::int AS n FROM support_threads WHERE buyer_user_id = ${maya.userId}
    `;
    expect(count).toEqual({ n: 0 });
  });

  it('is not there without a key, or while a founder has paused it', async () => {
    const maya = await buyer();
    const { post, question } = setUp([], { assistant: null });
    expect((await post(maya.cookie, question('Hi'))).status).toBe(503);
    expect(await assistantOpen(false, switches)).toBe(false);
    expect(await assistantOpen(true, switches)).toBe(true);
    const owner = { email: 'owner@streamerpay.example', now: NOW };
    const { userId: founderId } = await issueConsoleInvite(db.sql, owner);
    await setSwitch(db.sql, 'assistant', false, { founderId, reason: 'It said something odd' });
    expect(await assistantOpen(true, switches)).toBe(false);
    const paused = setUp([claudeMessage(helped())]);
    expect((await paused.post(maya.cookie, paused.question('Hi'))).status).toBe(503);
    expect(paused.requests).toEqual([]);
    await setSwitch(db.sql, 'assistant', true, { founderId, reason: 'Fixed' });
  });

  it('sends nobody to a page that is not there yet', () => {
    const answered = (flow: 'library' | 'activate' | 'account') =>
      assistantView({
        ...{ threadId: 't', topic: null, about: null },
        turns: [{ question: 'Q', state: 'answered', answer: 'A', sections: ['gone#gone'], flow }],
      }).turns[0]?.answer;
    expect(answered('activate')).toEqual({
      ...{ text: 'A', sources: [], flow: { label: 'Approve a device', href: '/activate' } },
    });
    expect(answered('library')?.flow?.href).toBe('/library');
    expect(answered('account')?.flow?.href).toBe('/account');
  });
});
