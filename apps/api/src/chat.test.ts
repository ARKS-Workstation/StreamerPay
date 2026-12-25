import { Writable } from 'node:stream';

import { ROUTE_LIMITS } from '@sp/config';
import { createRateLimiter, migrate } from '@sp/db';
import { CHAT_COMMANDS, chatPath } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { chatCommands } from './chat';
import { buildServer, type ApiServer } from './server';

const ORIGIN = 'https://streamerpay.example';
const NOON = new Date('2027-01-10T12:00:10.500Z');
/** How long a count may take on a busy machine. */
const IN_TIME = { timeout: 10_000 };

describe('GET /chat/<code>/<command> (plan 9.8, T40)', () => {
  const db = useTestDatabase();
  let sql: postgres.Sql;
  let app: ApiServer;
  /** Seconds since the first question. */
  let passed = 0;
  const elapsed = () => passed * 1000;
  let now = NOON;
  const clock = () => now;
  const lines: string[] = [];
  const logStream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      lines.push(chunk.toString());
      done();
    },
  });

  /** As the application role, as in production. */
  const connect = () =>
    postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });

  beforeAll(async () => {
    await migrate(db.url);
    sql = connect();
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

  const serve = (chat = chatCommands({ sql, publicOrigin: ORIGIN, elapsed, clock })) => {
    app = buildServer({
      logStream,
      chat,
      rateLimiter: createRateLimiter(sql, () => 'a'.repeat(64)),
    });
  };
  beforeEach(async () => {
    // A use is counted once its reply has gone, and one of the test before must not end up here.
    await sql.end({ timeout: 5 });
    sql = connect();
    lines.length = 0;
    passed = 0;
    now = NOON;
    await db.sql`DELETE FROM rate_limit_hits`;
    await db.sql`DELETE FROM command_hits`;
    await db.sql`UPDATE creators SET status = 'active', invite_unlocked_at = NULL`;
    serve();
  });
  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  const ask = (path: string, headers: Record<string, string> = {}) =>
    app.inject({
      method: 'GET',
      url: path,
      headers: { 'user-agent': 'Nightbot-URL-Fetcher/0.0.3', ...headers },
    });

  it('answers each command with one line of plain text', async () => {
    const replies = {
      code: 'Use code MAYA for 10% off any of our games: streamerpay.example/c/maya (Maya earns a commission)',
      game: "Maya's games, code applied: streamerpay.example/c/maya (Maya earns a commission)",
      earn: 'Stream our games, get 30% of each sale after sales tax and card fees. Free to join: streamerpay.example/join',
    };
    for (const command of CHAT_COMMANDS) {
      // The address in the lines that streamers paste.
      const response = await ask(chatPath('MAYA', command));
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe(replies[command]);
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

  describe('every use is counted (plan 9.8)', { timeout: 20_000 }, () => {
    /** What Nightbot says of the channel it asks from. */
    const from = (providerId: string, provider = 'twitch') => ({
      'nightbot-channel': `name=maya&displayName=Maya&provider=${provider}&providerId=${providerId}`,
    });
    const hits = () => db.sql<
      { code: string; command: string; at: string; count: number; verified: boolean }[]
    >`
      SELECT c.code, h.command, to_char(h.minute AT TIME ZONE 'UTC', 'HH24:MI:SS.MS') AS at,
             h.count, h.verified
      FROM command_hits h JOIN creator_codes c ON c.id = h.code_id
      ORDER BY h.minute, c.code, h.command
    `;
    /** All uses that are counted: a reply goes out before its use is. */
    const counted = async (uses: number) => {
      await expect
        .poll(async () => (await hits()).reduce((sum, { count }) => sum + count, 0), IN_TIME)
        .toBe(uses);
      return hits();
    };

    it('per code, command and minute, a reply from the cache as well', async () => {
      await db.sql`
        INSERT INTO creator_codes (creator_id, code, is_primary)
        SELECT id, 'MAYA_OLD', false FROM creators ON CONFLICT DO NOTHING
      `;
      await Promise.all([ask('/chat/MAYA/code'), ask('/chat/maya/code'), ask('/chat/MAYA/code')]);
      await ask('/chat/MAYA/game');
      await ask('/chat/MAYA_OLD/code');
      now = new Date(NOON.getTime() + 60_000);
      await ask('/chat/MAYA/code');
      const minute = { verified: false, at: '12:00:00.000' };
      expect(await counted(6)).toEqual([
        { ...minute, code: 'MAYA', command: 'code', count: 3 },
        { ...minute, code: 'MAYA', command: 'game', count: 1 },
        { ...minute, code: 'MAYA_OLD', command: 'code', count: 1 },
        { ...minute, code: 'MAYA', command: 'code', count: 1, at: '12:01:00.000' },
      ]);
    });

    it('AT-40 a chat hit without a matching channel header does not count as evidence', async () => {
      await ask('/chat/MAYA/code');
      for (const headers of [
        // Another channel, another platform with the same ID, a name alone, and nonsense.
        from('7002'),
        from('7001', 'youtube'),
        { 'nightbot-channel': 'name=maya&displayName=Maya&provider=twitch' },
        { 'nightbot-channel': '7001' },
        // What StreamElements and anybody else may send.
        { 'x-streamelements-channel': '7001', 'nightbot-user': 'providerId=7001&provider=twitch' },
      ]) {
        await ask('/chat/MAYA/code', headers);
      }
      expect(await counted(6)).toMatchObject([{ command: 'code', count: 6, verified: false }]);

      // From the streamer's own channel it does, for that command and minute alone.
      await ask('/chat/MAYA/code', from('7001'));
      await ask('/chat/MAYA/earn');
      expect(await counted(8)).toMatchObject([
        { command: 'code', count: 7, verified: true },
        { command: 'earn', count: 1, verified: false },
      ]);
      // A use that cannot be checked takes nothing back.
      await ask('/chat/MAYA/code');
      expect(await counted(9)).toMatchObject([
        { command: 'code', count: 8, verified: true },
        { command: 'earn', count: 1, verified: false },
      ]);
    });

    it('T49 one from their own channel, while they are live, unlocks their invites', async () => {
      await db.sql`
        INSERT INTO live_status (creator_id, platform, is_live, since, updated_at)
        SELECT id, 'twitch', true, ${NOON}, ${NOON} FROM creators
      `;
      try {
        await ask('/chat/MAYA/game', from('7002'));
        await counted(1);
        expect((await ask('/chat/MAYA/earn')).body).toMatch(/Free to join: \S+\/join$/);
        await ask('/chat/MAYA/game', from('7001'));
        await counted(3);
        // The reply is kept for a while.
        passed = 3600;
        expect((await ask('/chat/MAYA/earn')).body).toContain(
          ' streamerpay.example/join?ref=MAYA ',
        );
      } finally {
        await db.sql`DELETE FROM live_status`;
      }
    });

    it('is not a use when nobody can use the code, or only the headers are asked for', async () => {
      await ask('/chat/NOBODY/code', from('7001'));
      await app.inject({ method: 'HEAD', url: '/chat/MAYA/code', headers: from('7001') });
      await db.sql`UPDATE creators SET status = 'suspended'`;
      serve();
      await ask('/chat/MAYA/code', from('7001'));
      await db.sql`UPDATE creators SET status = 'active'`;
      serve();
      await ask('/chat/MAYA/game');
      expect(await counted(1)).toMatchObject([{ command: 'game' }]);
    });

    it('keeps nothing of who typed the command, in the count or in the log', async () => {
      const user = {
        'nightbot-user': 'name=some_viewer&provider=twitch&providerId=90417735&userLevel=everyone',
      };
      await ask('/chat/MAYA/code', { ...from('7001'), ...user });
      await counted(1);
      expect(lines.join('\n')).toContain('/chat/MAYA/code');
      expect(lines.join('\n')).not.toMatch(/some_viewer|90417735/);
    });

    it('never holds up a reply: a count that fails is only a line in the log', async () => {
      await db.sql`REVOKE INSERT ON command_hits FROM sp_app`;
      try {
        const response = await ask('/chat/MAYA/code', from('7001'));
        expect(response.statusCode).toBe(200);
        expect(response.body).toMatch(/^Use code MAYA /);
        await expect
          .poll(() => lines.join('\n'), IN_TIME)
          .toContain('a chat command was not counted');
      } finally {
        await db.sql`GRANT INSERT ON command_hits TO sp_app`;
      }
    });

    it('leaves a count that the application cannot take back, or move', async () => {
      await ask('/chat/MAYA/code', from('7001'));
      await counted(1);
      for (const change of [
        sql`DELETE FROM command_hits`,
        sql`UPDATE command_hits SET minute = minute - interval '1 day'`,
        sql`UPDATE command_hits SET command = 'game'`,
      ]) {
        await expect(change).rejects.toThrow(/permission denied/);
      }
    });
  });
});
