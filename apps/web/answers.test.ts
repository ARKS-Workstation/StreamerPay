import { randomUUID } from 'node:crypto';

import {
  approvedAnswers,
  bankAnswers,
  createSessionStore,
  getBankAnswer,
  issueConsoleInvite,
  migrate,
  type BankAnswer,
  type RateLimiter,
  type SessionStore,
} from '@sp/db';
import { REPLY_TOPICS } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { topicName } from './chrome/answer-copy';
import { answerParts, answerProblems, answerRoutes, bankByTopic } from './lib/answers';

const ORIGIN = 'https://streamerpay.example';
const NOW = new Date('2027-03-01T09:00:00Z');

describe('how the bank reads (plan 11.3)', () => {
  let made = 0;
  const entry = (over: Partial<BankAnswer>): BankAnswer => {
    made += 1;
    return {
      id: `entry-${made}`,
      topic: 'joining',
      question: 'How do I join?',
      answer: 'Sign in.',
      status: 'approved',
      replaces: null,
      approvedBy: null,
      approvedAt: null,
      createdAt: new Date(NOW.getTime() + made * 1000),
      ...over,
    };
  };

  it('puts new wording under the answer it replaces, and what is retired last', () => {
    const first = entry({});
    const second = entry({ status: 'draft' });
    const reworded = entry({ status: 'draft', replaces: first.id, topic: 'company' });
    const old = entry({ status: 'retired' });
    const older = entry({ status: 'retired', createdAt: new Date(0) });
    const orphan = entry({ status: 'draft', replaces: old.id, topic: 'earnings' });
    const { topics, retired } = bankByTopic([reworded, orphan, older, first, second, old]);
    expect(topics.map(({ topic, answers }) => [topic, answers.map(({ id }) => id)])).toEqual([
      ['earnings', [orphan.id]],
      ['joining', [first.id, reworded.id, second.id]],
    ]);
    expect(retired.map(({ id }) => id)).toEqual([old.id, older.id]);
    expect(bankByTopic([])).toEqual({ topics: [], retired: [] });
  });

  it('keeps the order it is given, as the first entries were all written at once', () => {
    const [third, first, second] = [entry({}), entry({}), entry({})].map((made) => ({
      ...made,
      createdAt: NOW,
    }));
    const all = [first, second, third].filter((made) => made !== undefined);
    expect(bankByTopic(all).topics[0]?.answers).toEqual(all);
  });

  it('reads with the terms in force, and marks what they fill in', () => {
    expect(
      answerParts('You get {{ creator_share }} of each sale. {{pending_total}} waits.'),
    ).toEqual([
      { text: 'You get ' },
      { slot: 'creator_share', value: '30%' },
      { text: ' of each sale. ' },
      // It depends on who asks.
      { slot: 'pending_total', value: null },
      { text: ' waits.' },
    ]);
    // What is no slot stays as it was written, for the check to find.
    expect(answerParts('{{<b>}} and {{constructor}}')).toEqual([
      { text: '{{<b>}}' },
      { text: ' and ' },
      { slot: 'constructor', value: null },
    ]);
  });

  it('is checked as a draft of the model would be: figures only as slots, and our links', () => {
    const problems = (answer: string, question = 'How do I join?') =>
      answerProblems({ question, answer }, ['streamerpay.example']).map(({ kind }) => kind);
    expect(problems('You get {{creator_share}}: https://streamerpay.example/join')).toEqual([]);
    expect(problems('You get 30%.')).toEqual(['digit', 'digit', 'percent_sign']);
    expect(problems('See evil.example.')).toEqual(['link']);
    expect(problems('Yes.', 'Do I get $5?')).toEqual(['currency_sign', 'digit']);
  });
});

/** The bank's routes on a real database as the app role, founders only, audited. */
it('has a name for every topic of a reply, and shows one that it does not know as it is', () => {
  const names = REPLY_TOPICS.map(topicName);
  expect(new Set(names).size).toBe(REPLY_TOPICS.length);
  for (const name of names) expect(name).toMatch(/^[A-Z][a-z ]+$/);
  for (const unknown of ['weather_talk', 'constructor']) expect(topicName(unknown)).toBe(unknown);
});

describe('the console’s answer bank (plan 11.3, P22)', () => {
  const db = useTestDatabase();
  const allowAll: RateLimiter = { check: async () => ({ allowed: true }) };
  let app: postgres.Sql;
  let sessions: SessionStore;
  let ada = { userId: '', cookie: '' };
  const deps = () => ({
    sql: app,
    sessions,
    limiter: allowAll,
    origin: ORIGIN,
    env: { TRUSTED_PROXY_HEADER: undefined },
    clock: () => NOW,
  });
  const post = async (path: string, body: unknown, cookie = ada.cookie) => {
    const [id = '', action] = path.split('/');
    const request = new Request(`${ORIGIN}/console/api/answers/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify(body),
    });
    const routes = answerRoutes(deps);
    const response = await (action === 'approve'
      ? routes.approve(request, id)
      : action === 'retire'
        ? routes.retire(request, id)
        : routes.save(request));
    expect(response.headers.get('cache-control')).toBe('no-store');
    return {
      status: response.status,
      body: (await response.json()) as {
        id?: string;
        status?: string;
        error?: { code: string; message: string };
      },
    };
  };
  const words = {
    topic: 'joining',
    question: 'Do I need a contract?',
    answer: 'You accept our terms as you sign in.\n\nThere’s nothing to sign.',
  };
  const read = ({ question, answer } = words) => ({ question, answer });
  const save = async (over: object = {}) => {
    const { status, body } = await post('', { ...words, ...over });
    expect(status).toBe(200);
    return body.id ?? '';
  };

  beforeAll(async () => {
    // The hosts that are ours, which a link in an email may lead to.
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('PUBLIC_ORIGIN', ORIGIN);
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    sessions = createSessionStore(app);
    const { userId } = await issueConsoleInvite(db.sql, { email: 'ada@example.test', now: NOW });
    const { token } = await sessions.signIn({ userId, method: 'passkey' });
    ada = { userId, cookie: `__Host-sp_session=${token}` };
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await app.end({ timeout: 5 });
  });

  it('takes an answer from a draft into use and out again, audited, a reason or none', async () => {
    const id = await save({ question: '  Do I need\u00A0a contract?\n', reason: 'They ask a lot' });
    expect(await getBankAnswer(app, id)).toMatchObject({ ...words, status: 'draft' });
    expect(await approvedAnswers(app)).toEqual([]);
    expect(await post(`${id}/approve`, read())).toEqual({
      status: 200,
      body: { id, status: 'approved' },
    });
    expect(await approvedAnswers(app)).toEqual([{ id, ...words }]);
    expect((await post(`${id}/retire`, { reason: 'Out of date' })).status).toBe(200);
    expect(await approvedAnswers(app)).toEqual([]);
    const audit = await db.sql`
      SELECT actor, action, reason FROM audit_log WHERE entity = ${`answer_bank:${id}`} ORDER BY id
    `;
    expect(audit).toEqual([
      { actor: `founder:${ada.userId}`, action: 'answer_bank.new_draft', reason: 'They ask a lot' },
      { actor: `founder:${ada.userId}`, action: 'answer_bank.approve', reason: null },
      { actor: `founder:${ada.userId}`, action: 'answer_bank.retire', reason: 'Out of date' },
    ]);
  });

  it('approves nothing that a draft made from it would be refused for', async () => {
    for (const answer of ['You get 30%.', 'Ask at evil.example.', 'You get {{your_bonus}}.']) {
      const id = await save({ answer });
      expect(await post(`${id}/approve`, read({ ...words, answer }))).toMatchObject({
        status: 422,
        body: {
          error: {
            code: 'draft_refused',
            message: 'Fix what the check found before approving.',
          },
        },
      });
      // Nor by reading out another wording than the one that is there.
      expect(await post(`${id}/approve`, read())).toMatchObject({
        status: 409,
        body: { error: { code: 'changed' } },
      });
      expect((await getBankAnswer(app, id))?.status).toBe('draft');
    }
  });

  it('rewords an answer in use with a draft that takes its place', async () => {
    const id = await save();
    await post(`${id}/approve`, read());
    expect((await post('', { ...words, id })).body.error?.code).toBe('not_draft');
    const answer = 'You accept our terms as you sign in, and that’s it.';
    const next = await save({ replaces: id, answer });
    expect(await approvedAnswers(app)).toEqual([{ id, ...words }]);
    expect((await post(`${next}/approve`, read({ ...words, answer }))).status).toBe(200);
    expect(await approvedAnswers(app)).toEqual([{ id: next, ...words, answer }]);
    expect((await getBankAnswer(app, id))?.status).toBe('retired');
    expect((await post(`${id}/retire`, {})).body.error).toMatchObject({
      code: 'retired',
      message: 'This answer is out of use already.',
    });
  });

  it('refuses what is no entry', async () => {
    const before = (await bankAnswers(app)).length;
    for (const body of [
      {},
      { ...words, topic: 'money_dispute' },
      { ...words, question: ' \u200B ' },
      { ...words, answer: '\n\n' },
      { ...words, question: 'x'.repeat(201) },
      { ...words, answer: 'x'.repeat(2001) },
      { ...words, status: 'approved' },
      { ...words, id: 'nope' },
      { ...words, id: randomUUID(), replaces: randomUUID() },
      { ...words, reason: 'a\u0000b' },
    ]) {
      expect((await post('', body)).status).toBe(400);
    }
    for (const body of [{}, { question: 1, answer: 2 }, { ...read(), status: 'approved' }]) {
      expect((await post(`${randomUUID()}/approve`, body)).status).toBe(400);
    }
    expect(await bankAnswers(app)).toHaveLength(before);
    for (const missing of [randomUUID(), 'nope']) {
      expect((await post(`${missing}/approve`, read())).status).toBe(404);
      expect((await post(`${missing}/retire`, {})).status).toBe(404);
    }
    expect((await post('', { ...words, id: randomUUID() })).status).toBe(404);
  });

  it('is for founders only', async () => {
    const id = await save();
    const streamer = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('sam@example.test', 'sam@example.test')
      RETURNING id
    `;
    const { token } = await sessions.signIn({
      userId: streamer[0]?.id ?? '',
      method: 'email_code',
    });
    for (const cookie of ['', `__Host-sp_session=${token}`]) {
      expect((await post('', words, cookie)).status).toBe(401);
      expect((await post(`${id}/approve`, read(), cookie)).status).toBe(401);
      expect((await post(`${id}/retire`, {}, cookie)).status).toBe(401);
    }
    expect((await getBankAnswer(app, id))?.status).toBe('draft');
  });
});
