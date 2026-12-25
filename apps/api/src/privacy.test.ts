import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { GAME_OPERATIONS } from '@sp/api-contract';
import { createSwitchReader, overlayAddressToken } from '@sp/db';
import { seedStreamer } from '@sp/db/fixtures';
import { seedSale } from '@sp/db/money-fixtures';
import { CHAT_COMMANDS, generateKeyEntry, parseKeyring } from '@sp/domain';
import { overlayPage } from '@sp/overlay/page';
import { describe, expect, it } from 'vitest';

import { chatCommands } from './chat';
import { useGameApi } from './game/test-helpers';
import { overlayRoutes } from './overlay';
import { buildServer } from './server';

/**
 * What the API never tells a streamer (plan 12.6, AT-23, AT-36): who bought with their code, from
 * where and for how much, and what a single streamer they invited sells or brings them. The pages of
 * the site are asked the same in `apps/web/e2e/privacy.e2e.ts`.
 */

/** Every name that a value in an answer can have. */
function namesIn(schema: unknown): string[] {
  if (typeof schema !== 'object' || schema === null) return [];
  return Object.entries(schema).flatMap(([key, value]) => [
    ...(key === 'properties' ? Object.keys(value as object) : []),
    ...namesIn(value),
  ]);
}

describe('what the API tells a streamer', () => {
  const game = useGameApi();

  it('comes from the addresses that are looked at here', () => {
    const server = readFileSync(fileURLToPath(new URL('./server.ts', import.meta.url)), 'utf8');
    const scopes = [...server.matchAll(/prefix: '([^']+)'/g)].map(([, prefix]) => prefix);
    // The webhooks answer Twitch, YouTube, Stripe and Resend. What is new has to be asked below.
    expect(scopes.sort()).toEqual(['/chat', '/o', '/v1/game', '/webhooks']);
    const theirs = Object.entries(GAME_OPERATIONS)
      .filter(([, { auth }]) => auth === 'creator_licence')
      .map(([id]) => id);
    expect(theirs.sort()).toEqual(['getCreatorBadge', 'getCreatorBadgeEvents', 'sendEvents']);
  });

  it('AT-36: has no place for a buyer or an amount in any answer to a game', () => {
    // An answer is written by its schema, so nothing else gets out.
    const names = Object.values(GAME_OPERATIONS).flatMap(({ response }) => namesIn(response));
    expect(names).toContain('sale_flash');
    expect(
      names.filter((name) =>
        /mail|buyer|customer|payer|country|region|price|cents|amount|total|tax|fee|earn|commission|share|referr|recruit|invite|balance|payout|order/i.test(
          name,
        ),
      ),
    ).toEqual([]);
  });

  it('AT-23 No API response gives a referrer any per-recruit amount or sale', async () => {
    const copy = await game.licence('creator');
    const pc = await game.device(copy);
    const { sql } = game.db;
    const [creator] = await sql<{ creatorId: string; code: string }[]>`
      SELECT k.creator_id AS "creatorId", k.code FROM creator_codes k
      JOIN creators c ON c.id = k.creator_id WHERE c.user_id = ${copy.userId}
    `;
    if (!creator) throw new Error('no streamer');
    // They agreed to the terms before their recruits did.
    await sql`
      INSERT INTO terms_acceptances (user_id, document, version, accepted_at)
      VALUES (${copy.userId}, 'creator', '1.0', '2026-01-01') ON CONFLICT DO NOTHING
    `;
    const badge = async (path: string) => {
      const answer = await game.get(pc, `/creator-badge${path}`);
      expect(answer.statusCode, answer.body).toBe(200);
      return answer;
    };
    const { cursor } = (await badge('/events')).json<{ cursor: string }>();

    // One sale of their own, at $31.37 with the tax, and three of two streamers they invited.
    const at = game.clock.now;
    const buyer = 'ada.secret@buyer.test';
    const own = await seedSale(sql, {
      ...{ code: creator.code, at, buyer: { email: buyer }, taxCents: 438n, feeCents: 211n },
    });
    const one = await seedStreamer(sql, 'sigrid_secret', { invitedBy: creator });
    const two = await seedStreamer(sql, 'tyra_secret', { invitedBy: creator });
    await seedSale(sql, { code: one.code, at, feeCents: 301n });
    await seedSale(sql, { code: one.code, at, game: 'szr', feeCents: 99n });
    await seedSale(sql, { code: two.code, at, game: 'cozy', feeCents: 44n });
    await sql`UPDATE orders SET tax_country = 'VU', ip_country = 'VU'`;
    const shares = await sql<{ cents: string }[]>`
      SELECT amount_cents::text AS cents FROM ledger_entries
      WHERE account_id = ${creator.creatorId} AND line = 'referral' ORDER BY amount_cents
    `;
    expect(shares.map(({ cents }) => cents)).toEqual(['43', '54', '120']);

    const events = await badge(`/events?since=${cursor}`);
    // Their own sale and no other, by nothing but its game and its moment.
    expect(events.json<{ events: object[] }>().events).toEqual([
      ...[{ id: expect.any(String) as string, game: 'horror', test: false }].map((sale) => ({
        ...sale,
        occurred_at: at.toISOString(),
      })),
    ]);
    const api = game.process().sql;
    const sealing = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
    const others = buildServer({
      logLevel: 'silent',
      rateLimiter: { check: async () => ({ allowed: true }) },
      switches: createSwitchReader(api, { ttlMs: 0 }),
      chat: chatCommands({ sql: api, publicOrigin: 'https://streamerpay.example' }),
      overlay: overlayRoutes({ sql: api, sealing, page: overlayPage, clock: () => at }),
    });
    const asked = [];
    for (const command of CHAT_COMMANDS) {
      asked.push(await others.inject({ url: `/chat/${creator.code}/${command}` }));
    }
    const token = await overlayAddressToken(api, { ...creator, sealing, now: at });
    const ticket = await others.inject({ method: 'POST', url: '/o/ticket', payload: { token } });
    const news = await others.inject({
      url: '/o/events?since=c0',
      headers: { authorization: `Bearer ${ticket.json<{ ticket: string }>().ticket}` },
    });
    asked.push(ticket, news);
    expect(asked.map(({ statusCode }) => statusCode)).toEqual(asked.map(() => 200));
    // On the stream, too, there is their own sale alone.
    expect(news.json<{ alerts: object[] }>().alerts).toEqual([
      { kind: 'sale', game: 'Horror game', count: 1, test: false },
    ]);
    await others.close();
    for (const { body, headers } of [await badge(''), events, ...asked]) {
      const said = `${JSON.stringify(headers)} ${body}`;
      for (const secret of [buyer, 'secret', '"VU"', own.orderId, own.buyerUserId, one.creatorId]) {
        expect(said).not.toContain(secret);
      }
      // What was paid, what it brought and what is shared, in dollars and in cents.
      expect(said).not.toMatch(/31\.37|3137|7\.46|\b746\b|1\.20|0\.54|0\.43|\$\d/);
    }
  });
});
