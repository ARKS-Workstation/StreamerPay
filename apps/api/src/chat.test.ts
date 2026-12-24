import { Writable } from 'node:stream';

import { ROUTE_LIMITS } from '@sp/config';
import { createRateLimiter, migrate } from '@sp/db';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { chatCommands } from './chat';
import { buildServer, type ApiServer } from './server';

const ORIGIN = 'https://streamerpay.example';

describe('GET /chat/<code>/<command> (plan 9.8, T40)', () => {
  const db = useTestDatabase();
  let sql: postgres.Sql;
  let app: ApiServer;
  /** Seconds since the first question. */
  let passed = 0;
  const elapsed = () => passed * 1000;
  const lines: string[] = [];
  const logStream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      lines.push(chunk.toString());
      done();
    },
  });

  beforeAll(async () => {
    await migrate(db.url);
    // As the application role, as in production.
    sql = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    await db.sql`
      WITH u AS (
        INSERT INTO users (email, email_normalized)
        VALUES ('maya@example.test', 'maya@example.test') RETURNING id
      ), agreed AS (
        INSERT INTO terms_acceptances (user_id, document, version)
        SELECT id, 'creator', '1.0' FROM u
      ), c AS (
        INSERT INTO creators (user_id, handle) SELECT id, 'maya' FROM u RETURNING id
      ), code AS (
        INSERT INTO creator_codes (code, creator_id, is_primary) SELECT 'MAYA', id, true FROM c
      )
      INSERT INTO channels (creator_id, platform, platform_channel_id, login, display_name,
                            verified_via, verified_at)
      SELECT id, 'twitch', '7001', 'maya', 'Maya', 'oauth', now() FROM c
    `;
    await db.sql`UPDATE games SET status = 'on_sale'`;
  }, DATABASE_HOOK_TIMEOUT_MS);

  const serve = (chat = chatCommands({ sql, publicOrigin: ORIGIN, elapsed })) => {
    app = buildServer({
      logStream,
      chat,
      rateLimiter: createRateLimiter(sql, () => 'a'.repeat(64)),
    });
  };
  beforeEach(async () => {
    lines.length = 0;
    passed = 0;
    await db.sql`DELETE FROM rate_limit_hits`;
    await db.sql`UPDATE creators SET status = 'active', invite_unlocked_at = NULL`;
    serve();
  });
  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  const ask = (path: string) =>
    app.inject({
      method: 'GET',
      url: path,
      headers: { 'user-agent': 'Nightbot-URL-Fetcher/0.0.3' },
    });

  it('answers each command with one line of plain text', async () => {
    const replies = {
      code: 'Use code MAYA for 10% off any of our games: streamerpay.example/c/maya (Maya earns a commission)',
      game: "Maya's games, code applied: streamerpay.example/c/maya (Maya earns a commission)",
      earn: 'Stream our games, get 30% of each sale after sales tax and card fees. Free to join: streamerpay.example/join',
    };
    for (const [command, body] of Object.entries(replies)) {
      const response = await ask(`/chat/MAYA/${command}`);
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe(body);
      expect(response.headers).toMatchObject({
        'content-type': 'text/plain; charset=utf-8',
        // A copy kept on the way would hide a use of the command from us.
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-robots-tag': 'noindex',
      });
    }
    expect((await ask('/chat/maya/code')).body).toBe(replies.code);
  });

  it('gives the same reply for 30 seconds, and then a new one', async () => {
    const first = (await ask('/chat/MAYA/earn')).body;
    await db.sql`UPDATE creators SET invite_unlocked_at = now()`;
    passed = 29.9;
    expect((await ask('/chat/maya/earn')).body).toBe(first);
    passed = 30;
    expect((await ask('/chat/MAYA/earn')).body).toContain('streamerpay.example/join?ref=MAYA ');
  });

  it('answers a code nobody can use with 200 too: the bots write any other status in the chat', async () => {
    const none = 'This code does not work right now. Our games: streamerpay.example';
    await db.sql`UPDATE creators SET status = 'suspended'`;
    for (const code of [
      'MAYA',
      'NOBODY',
      'a',
      '%20',
      "'; DROP TABLE creators; --",
      '%F0%9F%8E%AE',
    ]) {
      const response = await ask(`/chat/${encodeURI(code)}/code`);
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe(none);
    }
  });

  it('knows three commands and only asks, and never answers with a page', async () => {
    for (const path of ['/chat/MAYA/song', '/chat/MAYA', '/chat', '/chat/MAYA/code/x']) {
      const response = await ask(path);
      expect(response.statusCode).toBe(404);
      expect(response.headers['content-type']).toMatch(/^application\/json/);
    }
    const post = await app.inject({ method: 'POST', url: '/chat/MAYA/code' });
    expect(post.statusCode).toBeGreaterThanOrEqual(400);
  });

  it('is not limited per code, so that nobody can silence a streamer’s commands', async () => {
    expect(ROUTE_LIMITS['chat.reply']).toEqual({ ip: { limit: 1200, windowSeconds: 60 } });
    for (let i = 0; i < 40; i += 1) expect((await ask('/chat/MAYA/code')).statusCode).toBe(200);
  });

  it('looks the reply up again after a failure, and tells the chat nothing of it', async () => {
    let broken = true;
    const failing = new Proxy(sql, {
      apply: (target, that, args: unknown[]) => {
        if (broken) throw new Error('password authentication failed for user "x"');
        return Reflect.apply(target, that, args) as unknown;
      },
    });
    serve(chatCommands({ sql: failing, publicOrigin: ORIGIN, elapsed }));
    const failed = await ask('/chat/MAYA/code');
    expect(failed.statusCode).toBe(500);
    expect(failed.body).not.toContain('password');
    broken = false;
    expect((await ask('/chat/MAYA/code')).statusCode).toBe(200);
  });
});
