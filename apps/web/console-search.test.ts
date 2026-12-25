import { readdirSync } from 'node:fs';
import path from 'node:path';

import {
  createSessionStore,
  founderShortcuts,
  issueConsoleInvite,
  migrate,
  type RateLimiter,
} from '@sp/db';
import { seedOrder } from '@sp/db/fixtures';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CONSOLE_NAV, CONSOLE_PAGES } from './chrome/nav';
import { consoleSearchRoute, HITS, type ConsoleFound } from './lib/console-search';
import { founderShortcutsRoute } from './lib/founder-settings';

const ORIGIN = 'https://streamerpay.example';
const NOW = new Date('2027-03-03T09:00:00Z');
const allowAll: RateLimiter = { check: async () => ({ allowed: true }) };

/** The command palette's pages and its search (design 7.2, 8.2), on a real database. */
describe('the console’s command palette', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let founder = { userId: '', cookie: '' };
  let viewer = '';

  const cookieOf = async (userId: string, method: 'passkey' | 'twitch') =>
    `__Host-sp_session=${(await createSessionStore(app).signIn({ userId, method })).token}`;
  const deps = () => ({
    sql: app,
    sessions: createSessionStore(app),
    limiter: allowAll,
    origin: ORIGIN,
    env: { TRUSTED_PROXY_HEADER: undefined },
    clock: () => NOW,
    dates: async () => ({ locale: 'en-US', timeZone: 'UTC', now: NOW }),
  });
  const post = (body: unknown, cookie: string) =>
    new Request(`${ORIGIN}/console/api/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify(body),
    });
  const search = (body: unknown, cookie = founder.cookie) =>
    consoleSearchRoute(deps)(post(body, cookie));
  const find = async (typed: string) =>
    (await (await search({ find: typed })).json()) as ConsoleFound;

  /** Somebody who streams on Twitch and has agreed to the terms. */
  const streamer = async (handle: string, channel: string) => {
    const [one] = await db.sql<{ id: string; userId: string }[]>`
      WITH person AS (
        INSERT INTO users (email, email_normalized)
        VALUES (${`${handle}@example.com`}, ${`${handle}@example.com`}) RETURNING id
      ), agreed AS (
        INSERT INTO terms_acceptances (user_id, document, version, accepted_at)
        SELECT id, 'creator', '1.0', ${NOW} FROM person
      )
      INSERT INTO creators (user_id, handle) SELECT id, ${handle} FROM person
      RETURNING id, user_id AS "userId"
    `;
    if (!one) throw new Error('nobody was made');
    await db.sql`
      INSERT INTO channels (creator_id, platform, platform_channel_id, display_name, verified_via)
      VALUES (${one.id}, 'twitch', ${handle}, ${channel}, 'oauth')
    `;
    await db.sql`
      INSERT INTO creator_codes (code, creator_id, is_primary)
      VALUES (${handle.toUpperCase()}, ${one.id}, true)
    `;
    return one;
  };

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    const { userId } = await issueConsoleInvite(db.sql, { email: 'owner@example.test', now: NOW });
    founder = { userId, cookie: await cookieOf(userId, 'passkey') };
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app?.end({ timeout: 5 });
  });

  it('finds creators and leads by what is known of them, a few of each', async () => {
    const maya = await streamer('mayaplays', 'MayaPlays');
    viewer = await cookieOf(maya.userId, 'twitch');
    await db.sql`
      INSERT INTO leads (email, email_normalized, name, mx_ok, status, import_batch_id)
      SELECT 'maya' || n || '@lead.test', 'maya' || n || '@lead.test',
             CASE WHEN n > 1 THEN 'Maya ' || n END, true, 'imported', gen_random_uuid()
      FROM generate_series(1, ${HITS + 2}) n
    `;
    const found = await find('maya');
    expect(found.creators).toEqual([
      {
        id: maya.id,
        href: `/console/creators/${maya.id}`,
        label: 'MayaPlays',
        note: '@mayaplays · MAYAPLAYS · Open',
      },
    ]);
    expect(found.leads).toHaveLength(HITS);
    expect(await find('maya1@lead.test')).toMatchObject({
      creators: [],
      leads: [{ label: 'maya1@lead.test', note: 'Imported' }],
      others: [],
      orders: [],
      batches: [],
    });
    expect((await find('Maya 3')).leads).toMatchObject([
      { label: 'Maya 3', note: 'maya3@lead.test · Imported' },
    ]);
  });

  it('finds an order by its ID, on the page of whoever placed it', async () => {
    const buyer = { email: 'buyer@example.test' };
    const { orderId, buyerUserId } = await seedOrder(db.sql, { buyer, at: NOW });
    const another = await seedOrder(db.sql, {
      buyer: { userId: buyerUserId },
      game: 'cozy',
      at: NOW,
    });
    const page = `/console/messages/people/${buyerUserId}`;
    expect((await find(orderId)).orders).toEqual([
      { id: orderId, href: page, label: 'Horror game', note: 'Paid on Mar 3' },
    ]);
    // Whoever bought it is no creator and no lead, and has the same page.
    const { creators, leads, others } = await find(buyer.email);
    expect([creators, leads]).toEqual([[], []]);
    expect(others).toEqual([
      {
        id: buyerUserId,
        href: page,
        label: buyer.email,
        note: expect.stringMatching(/^Has an account, since /),
      },
    ]);
    // Two within a minute begin alike. Each is a row of its own, and an address is in neither.
    const start = orderId.slice(0, 8);
    const both = await search({ find: start });
    const text = await both.text();
    const { orders } = JSON.parse(text) as ConsoleFound;
    expect(orders.map(({ id }) => id)).toEqual(
      [another.orderId, orderId].filter((id) => id.startsWith(start)),
    );
    expect(new Set(orders.map(({ href }) => href))).toEqual(new Set([page]));
    expect(text).not.toContain(buyer.email);
  });

  it('finds a payout batch by its month', async () => {
    await db.sql`INSERT INTO payout_batches (period) VALUES ('2027-02-01')`;
    expect((await find('2027-02')).batches).toMatchObject([
      { href: '/console/payouts/2027-02', label: 'Payouts of February 2027', note: 'Draft' },
    ]);
  });

  it('answers founders only, and nothing that a link could hold', async () => {
    for (const cookie of ['', viewer]) {
      expect((await search({ find: 'maya' }, cookie)).status).toBe(401);
    }
    for (const body of [{}, { find: '' }, { find: 'a\nb' }, { find: 'a'.repeat(201) }]) {
      expect((await search(body)).status).toBe(400);
    }
    expect((await search({ find: 'maya' })).headers.get('cache-control')).toBe('no-store');
  });

  it('knows every page of the console that has an address of its own', () => {
    const root = path.join(import.meta.dirname, 'app/console/(shell)');
    const pages = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((file) => path.basename(file) === 'page.tsx')
      .map((file) => path.posix.join('/console', path.dirname(file)))
      // The ones for one creator, one lead and the like; and the root, which leads to the queue.
      .filter((address) => !address.includes('[') && address !== '/console');
    const listed = CONSOLE_PAGES.map(({ href }) => href);
    expect(pages.filter((address) => !listed.includes(address))).toEqual([]);
    // And no page that is not there: the sections that are not built yet have a page that says so.
    const sections = CONSOLE_NAV.map(({ href }) => href);
    expect(listed.filter((href) => !pages.includes(href) && !sections.includes(href))).toEqual([]);
    expect(new Set(listed).size).toBe(listed.length);
  });

  it('switches a founder’s single keys off and on, for them alone', async () => {
    const save = async (body: unknown, cookie = founder.cookie) =>
      (await founderShortcutsRoute(deps)(post(body, cookie))).status;
    expect(await save({ on: false })).toBe(200);
    expect(await founderShortcuts(app, founder.userId)).toBe(false);
    expect(await save({ on: true })).toBe(200);
    expect(await founderShortcuts(app, founder.userId)).toBe(true);
    expect(await save({ on: 'no' })).toBe(400);
    expect(await save({ on: false }, viewer)).toBe(401);
    expect(await founderShortcuts(app, founder.userId)).toBe(true);
  });
});
