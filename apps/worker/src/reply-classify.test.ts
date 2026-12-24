import { randomBytes, randomUUID } from 'node:crypto';

import { terms } from '@sp/config';
import {
  migrate,
  openReplyWords,
  recordClassification,
  storeReply,
  type TransactionalQueue,
} from '@sp/db';
import { FOUNDER_REASONS, parseKeyring } from '@sp/domain';
import { claudeClient, classifyReply } from '@sp/integrations';
import {
  CLAUDE_ANSWERS,
  claudeMessage,
  claudeStub,
  sorted,
  type ClaudeMessage,
} from '@sp/integrations/fixtures/claude';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const NOW = new Date('2026-11-05T10:00:00Z');

describe('replies that Claude cannot settle (plan 11.3, P23)', () => {
  const db = useTestDatabase();
  const sealing = parseKeyring(
    `1:${randomBytes(32).toString('base64')}`,
    { min: 32, max: 32 },
    'SEALING_KEYS',
  );
  const queue: TransactionalQueue = { send: () => Promise.resolve(randomUUID()) };
  let app: postgres.Sql;

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      max: 3,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  /** A stored reply, asked about as the API would answer. */
  const ask = async (given: ClaudeMessage) => {
    const reply = await storeReply(
      app,
      { queue, sealing },
      {
        providerMessageId: `test:${randomUUID()}`,
        sender: `${randomUUID()}@streams.example`,
        senderCheck: 'pass',
        words: { subject: 'Re: Hi', text: 'Tell me more', whole: false, attachments: 0 },
        automatic: null,
        receivedAt: NOW,
      },
      { requestId: 'req-1', now: NOW },
    );
    if (reply.status !== 'stored') throw new Error(reply.status);
    const [row] = await app<{ id: string; body_encrypted: Buffer; body_key_version: number }[]>`
      SELECT id, body_encrypted, body_key_version FROM inbound_replies WHERE id = ${reply.id}
    `;
    if (!row) throw new Error('not stored');
    const claude = claudeClient({
      apiKey: 'sk-ant-fixture-key',
      model: terms.ai_model,
      fetch: claudeStub(given).fetch,
      log: () => undefined,
    });
    const { text, subject } = openReplyWords(sealing, row);
    const answer = await classifyReply(claude, { text, subject, stage: 'stranger' });
    return { replyId: reply.id, answer };
  };
  /** What stands in the table and in the queue about a reply. */
  const outcome = async (replyId: string) => {
    const [reply] = await db.sql<{ category: string | null; model: string | null }[]>`
      SELECT classification->>'category' AS category, model FROM inbound_replies
      WHERE id = ${replyId}
    `;
    const items = await db.sql<{ evidence: object; urgent: boolean }[]>`
      SELECT evidence, urgent FROM founder_queue_items WHERE subject = ${`inbound_reply:${replyId}`}
    `;
    return { reply, items: [...items] };
  };

  it.each([
    ['refused', 'refused'],
    ['allRefused', 'refused'],
    ['cutOff', 'cut_off'],
    ['wrongForm', 'unreadable'],
    ['notJson', 'unreadable'],
  ] as const)('wait for a founder, unsorted, when the answer is %s', async (name, why) => {
    const { replyId, answer } = await ask(CLAUDE_ANSWERS[name]);
    expect(await recordClassification(app, { replyId, answer, now: NOW })).toBe('recorded');
    expect(await outcome(replyId)).toEqual({
      reply: { category: null, model: null },
      items: [
        { evidence: { why: FOUNDER_REASONS[why], category: null, topics: [] }, urgent: false },
      ],
    });
  });

  it.each([
    ['needsHuman', 'needs_human', 'question'],
    ['lowConfidence', 'low_confidence', 'other'],
  ] as const)('wait for a founder, with what Claude thinks, on %s', async (name, why, category) => {
    const { replyId, answer } = await ask(CLAUDE_ANSWERS[name]);
    await recordClassification(app, { replyId, answer, now: NOW });
    expect(await outcome(replyId)).toEqual({
      reply: { category, model: terms.ai_model },
      items: [
        {
          evidence: { why: FOUNDER_REASONS[why], category, topics: ['joining'] },
          urgent: false,
        },
      ],
    });
  });

  it('wait for no one when Claude is sure', async () => {
    const { replyId, answer } = await ask(CLAUDE_ANSWERS.answered);
    await recordClassification(app, { replyId, answer, now: NOW });
    expect(await outcome(replyId)).toEqual({
      reply: { category: 'interested', model: terms.ai_model },
      items: [],
    });
  });

  it('are sorted once, whichever answer comes first', async () => {
    const { replyId, answer } = await ask(CLAUDE_ANSWERS.needsHuman);
    const later = (await ask(claudeMessage(sorted({ category: 'hostile' })))).answer;
    const results = await Promise.all([
      recordClassification(app, { replyId, answer, now: NOW }),
      recordClassification(app, { replyId, answer: later, now: NOW }),
    ]);
    expect(results.toSorted()).toEqual(['already_sorted', 'recorded']);
    const first = await outcome(replyId);
    expect(await recordClassification(app, { replyId, answer: later, now: NOW })).toBe(
      'already_sorted',
    );
    expect(await outcome(replyId)).toEqual(first);
    expect(await recordClassification(app, { replyId: randomUUID(), answer, now: NOW })).toBe(
      'already_sorted',
    );
  });
});
