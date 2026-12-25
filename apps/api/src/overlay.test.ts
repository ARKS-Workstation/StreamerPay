import { Writable } from 'node:stream';

import { ROUTE_LIMITS } from '@sp/config';
import { createRateLimiter, migrate, overlayAddressToken, renewOverlayAddress } from '@sp/db';
import {
  generateKeyEntry,
  overlayTicket,
  overlayToken,
  parseKeyring,
  readOverlayTicket,
  readOverlayToken,
  uuidv7,
} from '@sp/domain';
import { TicketAnswer } from '@sp/overlay';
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
    });
    app = buildServer({
      logLevel: 'trace',
      logStream,
      rateLimiter: createRateLimiter(sql, (_scope, value) =>
        Buffer.from(value).toString('hex').padEnd(64, '0').slice(0, 64),
      ),
      trustedProxyHeader: 'do-connecting-ip',
      overlay: overlayRoutes({ sql, sealing, page: overlayPage, clock: () => now }),
    });
    const [creator] = await db.sql<{ id: string }[]>`
      WITH person AS (
        INSERT INTO users (email, email_normalized)
        VALUES ('maya@example.test', 'maya@example.test') RETURNING id
      )
      INSERT INTO creators (user_id, handle) SELECT id, 'maya' FROM person RETURNING id
    `;
    creatorId = creator?.id ?? '';
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app.close();
    await sql.end({ timeout: 5 });
  });
  beforeEach(async () => {
    now = START;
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

  it('AT-37 has no overlay token or ticket in any line of the log', async () => {
    lines.length = 0;
    const { ticket } = (await show({ token })).json() as TicketAnswer;
    await show({ ticket });
    await show({ token: `${token}x` });
    await show(`{"token":"${token}"`);
    await show(`{"token":"${token}","ticket":"${ticket}"}`);
    // Somebody who mistakes the # for something else.
    for (const url of [
      `/o/${token}`,
      `/o?${token}`,
      `/o/ticket?ticket=${ticket}`,
      `/o/${ticket}`,
    ]) {
      await app.inject({ method: 'GET', url, headers: { referer: `https://x.test/o#${token}` } });
    }
    await app.inject({ method: 'GET', url: '/o', headers: { authorization: `Bearer ${ticket}` } });
    const log = lines.join('');
    expect(lines.length).toBeGreaterThan(15);
    expect(log).toContain('/o/ticket');
    for (const secret of [token, ticket]) {
      expect(log).not.toContain(secret);
      expect(log).not.toContain(secret.slice(5, 30));
    }
  });
});
