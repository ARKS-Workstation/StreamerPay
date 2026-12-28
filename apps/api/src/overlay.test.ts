import { Writable } from 'node:stream';

import { ROUTE_LIMITS } from '@sp/config';
import {
  createRateLimiter,
  createSwitchReader,
  migrate,
  overlayAddressToken,
  renewOverlayAddress,
  resetOverlayCount,
  sendTestAlert,
  setSwitch,
} from '@sp/db';
import {
  generateKeyEntry,
  overlayTicket,
  overlayToken,
  parseKeyring,
  readOverlayTicket,
  readOverlayToken,
  uuidv7,
} from '@sp/domain';
import { Alert, Counter, EventsAnswer, Layout, TicketAnswer } from '@sp/overlay';
import { overlayPage } from '@sp/overlay/page';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { Value } from 'typebox/value';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { overlayRoutes } from './overlay';
import { buildServer, type ApiServer } from './server';

describe('the stream overlay (plan 9.7, T39)', () => {
  const db = useTestDatabase();
  const sealing = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
  const START = new Date('2027-03-01T18:00:00Z');
  let sql: postgres.Sql;
  let app: ApiServer;
  let now = START;
  let creatorId = '';
  let token = '';
  /** Seconds that the api's own clock has counted. */
  let passed = 0;
  /** How often the database was asked anything. */
  let queries = 0;
  const lines: string[] = [];
  const logStream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      lines.push(chunk.toString());
      done();
    },
  });

  beforeAll(async () => {
    await migrate(db.url);
    sql = postgres(db.url, {
      max: 4,
      prepare: false,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
      debug: () => (queries += 1),
    });
    app = buildServer({
      logLevel: 'trace',
      logStream,
      rateLimiter: createRateLimiter(sql, (_scope, value) =>
        Buffer.from(value).toString('hex').padEnd(64, '0').slice(0, 64),
      ),
      trustedProxyHeader: 'do-connecting-ip',
      switches: createSwitchReader(sql, { ttlMs: 0 }),
      overlay: overlayRoutes({
        ...{ sql, sealing, page: overlayPage, clock: () => now },
        elapsed: () => passed * 1000,
      }),
    });
    const [creator] = await db.sql<{ id: string }[]>`
      WITH person AS (
        INSERT INTO users (email, email_normalized)
        VALUES ('maya@example.test', 'maya@example.test') RETURNING id
      )
      INSERT INTO creators (user_id, handle) SELECT id, 'maya' FROM person RETURNING id
    `;
    creatorId = creator?.id ?? '';
    await db.sql`
      INSERT INTO creator_codes (creator_id, code, is_primary) VALUES (${creatorId}, 'MAYA', true)
    `;
    await db.sql`UPDATE games SET status = 'on_sale' WHERE slug = 'horror'`;
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app.close();
    await sql.end({ timeout: 5 });
  });
  beforeEach(async () => {
    now = START;
    passed += 10;
    token = (await overlayAddressToken(sql, { creatorId, sealing, now })) ?? '';
    await db.sql`DELETE FROM rate_limit_hits`;
  });

  const show = (body: unknown, ip = '203.0.113.7') =>
    app.inject({
      method: 'POST',
      url: '/o/ticket',
      headers: { 'content-type': 'application/json', 'do-connecting-ip': ip },
      payload: typeof body === 'string' ? body : JSON.stringify(body),
    });
  const refusal = async (body: unknown) => {
    const answer = await show(body);
    return [answer.statusCode, (answer.json() as { error: { code: string } }).error.code];
  };

  describe('GET /o', () => {
    it('is the same page for everybody, and tells nobody where it came from', async () => {
      for (const url of ['/o', '/o/']) {
        const page = await app.inject({ method: 'GET', url });
        expect([page.statusCode, page.body]).toEqual([200, overlayPage.html]);
        expect(page.headers).toMatchObject({
          'content-type': 'text/html; charset=utf-8',
          'referrer-policy': 'no-referrer',
          'x-robots-tag': 'noindex, nofollow',
          'content-security-policy': overlayPage.policy,
          'x-content-type-options': 'nosniff',
          'x-frame-options': 'DENY',
          'cache-control': 'public, max-age=300',
        });
        expect(page.headers['set-cookie']).toBeUndefined();
      }
    });
  });

  describe('POST /o/ticket', () => {
    it('gives a ticket for the token, and where the streamer wants things', async () => {
      const answer = await show({ token });
      expect(answer.statusCode, answer.body).toBe(200);
      expect(Value.Check(TicketAnswer, answer.json())).toBe(true);
      expect(answer.json()).toEqual({
        ticket: expect.any(String) as string,
        renew_after: 900,
        layout: { alert: 'top_center', counter: 'top_right', calm: false, version: 0 },
      });
      expect(answer.headers).toMatchObject({
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'x-robots-tag': 'noindex, nofollow',
      });
      const { ticket } = answer.json() as TicketAnswer;
      expect(ticket).not.toContain(token.slice(4));
      expect(readOverlayTicket(sealing, ticket, now)).toMatchObject({
        ...{ creatorId, tokenId: readOverlayToken(token)?.id, asks: true },
      });
    });

    it('gives a new one for a ticket, for 30 days and with the settings of the day', async () => {
      const { ticket } = (await show({ token })).json() as TicketAnswer;
      now = new Date(START.getTime() + 30 * 86_400_000 - 1000);
      await db.sql`
        INSERT INTO overlay_settings (creator_id, alert_at, calm) VALUES (${creatorId}, 'top_left', true)
      `;
      const next = (await show({ ticket })).json() as TicketAnswer;
      await db.sql`DELETE FROM overlay_settings`;
      expect(next.layout).toEqual({
        ...{ alert: 'top_left', counter: 'top_right', calm: true, version: 1 },
      });
      expect(readOverlayTicket(sealing, next.ticket, now)).toMatchObject({ asks: true });
      now = new Date(START.getTime() + 30 * 86_400_000);
      expect(await refusal({ ticket })).toEqual([401, 'overlay_closed']);
      expect((await show({ ticket: next.ticket })).statusCode).toBe(200);
    });

    it('refuses both once the address was changed', async () => {
      const { ticket } = (await show({ token })).json() as TicketAnswer;
      const fresh = await renewOverlayAddress(sql, { creatorId, sealing, now });
      for (const shown of [{ token }, { ticket }]) {
        expect(await refusal(shown)).toEqual([401, 'overlay_closed']);
      }
      expect((await show({ token: fresh })).statusCode).toBe(200);
    });

    it('takes nothing that is made up, and nothing else', async () => {
      const { id = '' } = readOverlayToken(token) ?? {};
      const others = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
      for (const shown of [
        { token: overlayToken(others, id).token },
        { token: overlayToken(sealing, uuidv7()).token },
        { token: '' },
        { ticket: '' },
        { ticket: overlayTicket(others, { tokenId: id, creatorId }, now) },
        // Each stands for itself.
        { ticket: token },
        { token: overlayTicket(sealing, { tokenId: id, creatorId }, now) },
      ]) {
        expect((await refusal(shown))[0], JSON.stringify(Object.keys(shown))).toBeOneOf([400, 401]);
      }
      for (const odd of [
        '{}',
        '[]',
        'null',
        '"x"',
        '{"token":1}',
        '{"token":',
        { token, ticket: 'x' },
      ]) {
        expect((await show(odd)).statusCode, JSON.stringify(odd).slice(0, 12)).toBe(400);
      }
      expect((await show({ token: 'x'.repeat(2000) })).statusCode).toBe(413);
    });

    it('stops whoever asks without end, and says when to come back', async () => {
      const { limit } = ROUTE_LIMITS['overlay.ticket'].ip;
      for (let asked = 0; asked < limit; asked += 1) {
        expect((await show({ token })).statusCode).toBe(200);
      }
      const over = await show({ token });
      expect(over.statusCode).toBe(429);
      expect(Number(over.headers['retry-after'])).toBeGreaterThan(0);
      expect((await show({ token }, '203.0.113.8')).statusCode).toBe(200);
    });
  });

  describe('GET /o/events', () => {
    const sale = (game = 'horror', at = now, kind = 'sale') => sql`
      INSERT INTO sale_events (creator_id, game_id, kind, created_at)
      SELECT ${creatorId}, id, ${kind}, ${at} FROM games WHERE slug = ${game}
    `;
    let ticket = '';
    beforeEach(async () => {
      ({ ticket } = (await show({ token })).json() as TicketAnswer);
      await db.sql`DELETE FROM sale_events`;
      await db.sql`DELETE FROM overlay_settings`;
    });
    const ask = (since?: string, headers: Record<string, string> = {}) =>
      app.inject({
        method: 'GET',
        url: `/o/events${since === undefined ? '' : `?since=${since}`}`,
        headers: { authorization: `Bearer ${ticket}`, ...headers },
      });
    /** What it answers once the last answer is a second old. */
    const news = async (since?: string): Promise<EventsAnswer> => {
      passed += 1;
      const answer = await ask(since);
      expect(answer.statusCode, answer.body).toBe(200);
      expect(Value.Check(EventsAnswer, answer.json())).toBe(true);
      return answer.json() as EventsAnswer;
    };
    const one = (game: string, change: Partial<Alert> = {}): Alert => ({
      ...{ kind: 'sale', game, count: 1, test: false, ...change },
    });

    it('starts from now, and tells of each sale once', async () => {
      await sale();
      const start = await news();
      expect(start).toEqual({
        ...{ cursor: 'c1', code: 'MAYA', alerts: [], layout: 0 },
        counter: { kind: 'stream', value: 1 },
      });
      expect(await news(start.cursor)).toEqual(start);
      await sale('cozy');
      const told = await news(start.cursor);
      expect(told).toMatchObject({ cursor: 'c2', alerts: [one('Cozy platformer')] });
      expect(told.counter?.value).toBe(2);
      // An answer that got lost is given again; the next one does not repeat it.
      expect(await news(start.cursor)).toEqual(told);
      expect((await news(told.cursor)).alerts).toEqual([]);
    });

    it('makes one alert of several of the same, in the order they began', async () => {
      const { cursor } = await news();
      for (const game of ['cozy', 'horror', 'cozy', 'cozy']) await sale(game);
      await sale('szr', now, 'notify_signup');
      await sendTestAlert(sql, creatorId, now);
      expect((await news(cursor)).alerts).toEqual([
        one('Cozy platformer', { count: 3 }),
        one('Horror game'),
        one('SZR racing', { kind: 'signup' }),
        one('Horror game', { test: true }),
      ]);
    });

    it('shows nothing that is old when it comes back, and has counted it', async () => {
      const { cursor } = await news();
      await sale();
      await sale();
      now = new Date(now.getTime() + 8 * 3_600_000);
      const { ticket: later } = (await show({ ticket })).json() as TicketAnswer;
      ticket = later;
      await sale('cozy');
      const back = await news(cursor);
      expect(back.alerts).toEqual([one('Cozy platformer')]);
      expect(back.counter?.value).toBe(3);
    });

    it('starts from now with a cursor that it never gave, and refuses what is none', async () => {
      const { cursor } = await news();
      await sale();
      for (const odd of ['c9', 'c4000000000']) {
        expect(await news(odd)).toMatchObject({ cursor: 'c1', alerts: [] });
      }
      expect((await news(cursor)).alerts).toHaveLength(1);
      for (const odd of ['7', 'c-1', 'c', "c1' OR 1", 'c12345678901']) {
        expect((await ask(encodeURIComponent(odd))).statusCode, odd).toBe(400);
      }
      expect((await ask('c1&price=1')).statusCode).toBe(400);
    });

    it('is a 304 for what the overlay knows already', async () => {
      passed += 1;
      const first = await ask('c0');
      const tag = String(first.headers.etag);
      expect(first.headers).toMatchObject({
        'cache-control': 'no-store',
        'x-robots-tag': 'noindex, nofollow',
      });
      // Also when somebody on the way has compressed the answer, and so marked its tag as weak.
      for (const kept of [tag, `W/${tag}`]) {
        passed += 1;
        const same = await ask('c0', { 'if-none-match': kept });
        expect([same.statusCode, same.body, same.headers.etag], kept).toEqual([304, '', tag]);
        expect(same.headers['cache-control']).toBe('no-store');
      }
      await sale();
      passed += 1;
      const changed = await ask('c0', { 'if-none-match': tag });
      expect(changed.statusCode).toBe(200);
      expect(changed.headers.etag).not.toBe(tag);
    });

    it('looks a streamer up once a second, however many overlays ask', async () => {
      // The switches have a clock of their own, and are read once in a while.
      const quick = buildServer({
        logLevel: 'silent',
        switches: createSwitchReader(sql),
        overlay: overlayRoutes({
          ...{ sql, sealing, page: overlayPage, clock: () => now },
          elapsed: () => passed * 1000,
        }),
      });
      const poll = () =>
        quick.inject({ url: '/o/events', headers: { authorization: `Bearer ${ticket}` } });
      expect((await poll()).statusCode).toBe(200);
      passed += 0.999;
      queries = 0;
      const answers = await Promise.all(Array.from({ length: 50 }, poll));
      expect(new Set(answers.map(({ statusCode }) => statusCode))).toEqual(new Set([200]));
      expect(queries).toBe(0);
      passed += 0.001;
      await Promise.all(Array.from({ length: 50 }, poll));
      expect(queries).toBe(1);
      await quick.close();
    });

    it('needs a ticket that is not too old, and whose address was not changed since', async () => {
      for (const authorization of ['', `Bearer ${token}`, ticket, 'Bearer x', 'Basic bWF5YQ==']) {
        const refused = await ask(undefined, { authorization });
        expect([
          refused.statusCode,
          (refused.json() as { error: { code: string } }).error.code,
        ]).toEqual([401, 'overlay_closed']);
      }
      now = new Date(START.getTime() + 30 * 60_000);
      expect((await ask()).statusCode).toBe(401);
      now = START;
      expect((await ask()).statusCode).toBe(200);
      await renewOverlayAddress(sql, { creatorId, sealing, now });
      passed += 1;
      expect((await ask()).statusCode).toBe(401);
    });

    it('stays quiet while the founders have paused alerts, about that time ever after, and counts', async () => {
      const [founder] = await db.sql<{ id: string }[]>`
        WITH person AS (
          INSERT INTO users (email, email_normalized)
          VALUES ('ada@example.test', 'ada@example.test') RETURNING id
        ) INSERT INTO founders (user_id) SELECT id FROM person RETURNING user_id AS id
      `;
      const run = (on: boolean) =>
        setSwitch(sql, 'overlay_alerts', on, {
          founderId: founder?.id ?? '',
          reason: 'A wrong one',
        });
      const { cursor } = await news();
      await run(false);
      await sale();
      const paused = await news(cursor);
      await run(true);
      expect(paused).toMatchObject({ cursor: 'c1', alerts: [], counter: { value: 1 } });
      expect((await news(paused.cursor)).alerts).toEqual([]);
    });

    it('shows nothing at all while the streamer is suspended', async () => {
      const { cursor } = await news();
      await sale();
      await db.sql`UPDATE creators SET status = 'suspended'`;
      const gone = await news(cursor);
      await db.sql`UPDATE creators SET status = 'active'`;
      expect(gone).toEqual({ cursor: 'c1', code: null, alerts: [], counter: null, layout: 0 });
    });

    it('says when the layout has changed, and starts to count again at "Reset"', async () => {
      await sale();
      expect(await news()).toMatchObject({ layout: 0, counter: { value: 1 } });
      await db.sql`
        INSERT INTO overlay_settings (creator_id, counter, calm) VALUES (${creatorId}, 'stream', true)
      `;
      expect(await news()).toMatchObject({ layout: 1 });
      await resetOverlayCount(sql, creatorId, new Date(now.getTime() + 1));
      expect(await news()).toMatchObject({ layout: 1, counter: { kind: 'stream', value: 0 } });
    });
  });

  it('AT-37 has no field for a price, a country, a buyer or earnings', () => {
    const fields = (schema: { properties: object; additionalProperties?: unknown }) => {
      expect(schema.additionalProperties).toBe(false);
      return Object.keys(schema.properties);
    };
    expect({
      ticket: fields(TicketAnswer),
      layout: fields(Layout),
      events: fields(EventsAnswer),
      alert: fields(Alert),
      counter: fields(Counter),
    }).toEqual({
      ticket: ['ticket', 'renew_after', 'layout'],
      layout: ['alert', 'counter', 'calm', 'version'],
      events: ['cursor', 'code', 'alerts', 'counter', 'layout'],
      alert: ['kind', 'game', 'count', 'test'],
      counter: ['kind', 'value'],
    });
    expect(JSON.stringify([TicketAnswer, EventsAnswer])).not.toMatch(
      /price|cents|amount|country|buyer|email|earn|commission/i,
    );
  });

  it('AT-37 has no overlay token or ticket in any line of the log', async () => {
    lines.length = 0;
    const { ticket } = (await show({ token })).json() as TicketAnswer;
    for (const since of ['', '?since=c0', `?since=${token}`, `?${ticket}`]) {
      await app.inject({
        url: `/o/events${since}`,
        headers: { authorization: `Bearer ${ticket}` },
      });
    }
    await show({ ticket });
    await show({ token: `${token}x` });
    await show(`{"token":"${token}"`);
    await show(`{"token":"${token}","ticket":"${ticket}"}`);
    // Somebody who mistakes the # for something else.
    for (const url of [
      `/o/${token}`,
      `/o%23${token}`,
      `/o?${token}`,
      `/o/ticket?ticket=${ticket}`,
      `/o/${ticket}`,
    ]) {
      await app.inject({ method: 'GET', url, headers: { referer: `https://x.test/o#${token}` } });
    }
    await app.inject({ method: 'GET', url: '/o', headers: { authorization: `Bearer ${ticket}` } });
    const log = lines.join('');
    expect(lines.length).toBeGreaterThan(15);
    // Every overlay asks every few seconds, so that is not written down.
    expect(log).not.toContain('/o/events');
    expect(log).toContain('/o/ticket');
    for (const secret of [token, ticket]) {
      expect(log).not.toContain(secret);
      expect(log).not.toContain(secret.slice(5, 30));
    }
  });
});
