import { createSessionStore, migrate } from '@sp/db';
import {
  DEVICE_COOKIE_NAME,
  deviceHash,
  generateKeyEntry,
  hashIp,
  loadKeyrings,
  newDeviceId,
  SESSION_COOKIE_NAME,
} from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import { NextRequest } from 'next/server';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { webSessionStore, webSql } from './lib/db';
import type { noteSighting } from './lib/sightings';
import type { proxy } from './proxy';

/**
 * Where a streamer opens their dashboard (plan 13, R2 of the cookie decision), from the request
 * itself: the real proxy, with the app's database role.
 */

const ORIGIN = 'https://streamerpay.example';
const IP_HEADER = 'x-test-client-ip';
const ADDRESS = '203.0.113.9';

/** Loaded once the settings below are in place. */
interface Modules {
  proxy: typeof proxy;
  webSql: typeof webSql;
  webSessionStore: typeof webSessionStore;
  noteSighting: typeof noteSighting;
}

describe('dashboard sightings (plan 13)', () => {
  const db = useTestDatabase();
  let web: Modules;
  /** The Cookie header of somebody signed in, by who they are. */
  const signedIn = new Map<string, string>();
  const users = new Map<string, string>();

  beforeAll(async () => {
    await migrate(db.url);
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('LOG_LEVEL', 'fatal');
    vi.stubEnv('TRUSTED_PROXY_HEADER', IP_HEADER);
    vi.stubEnv('IP_HASH_KEYS', generateKeyEntry(4));
    vi.stubEnv('ACCOUNT_HASH_KEYS', generateKeyEntry(1));
    vi.stubEnv('SEALING_KEYS', generateKeyEntry(1));
    const url = new URL(db.url);
    url.searchParams.set('options', '-c role=sp_app');
    vi.stubEnv('DATABASE_URL', url.toString());
    vi.resetModules();
    web = {
      ...(await import('./proxy')),
      ...(await import('./lib/db')),
      ...(await import('./lib/sightings')),
    };

    const sessions = createSessionStore(db.sql);
    // A buyer; a creator at each step of signing up; a finished one; one who closed the account.
    for (const [name, creator] of Object.entries({
      buyer: null,
      nocode: { code: false, terms: false, status: 'active' },
      noterms: { code: true, terms: false, status: 'active' },
      maya: { code: true, terms: true, status: 'active' },
      closed: { code: true, terms: true, status: 'closed' },
    })) {
      const [user] = await db.sql<{ id: string }[]>`
        INSERT INTO users (email, email_normalized)
        VALUES (${`${name}@example.com`}, ${`${name}@example.com`}) RETURNING id
      `;
      const userId = user?.id ?? '';
      users.set(name, userId);
      if (creator) {
        const [row] = await db.sql<{ id: string }[]>`
          INSERT INTO creators (user_id, handle, status)
          VALUES (${userId}, ${name}, ${creator.status}) RETURNING id
        `;
        if (creator.code) {
          await db.sql`
            INSERT INTO creator_codes (code, creator_id, is_primary)
            VALUES (${name.toUpperCase()}, ${row?.id ?? ''}, true)
          `;
        }
        if (creator.terms) {
          await db.sql`
            INSERT INTO terms_acceptances (user_id, document, version)
            VALUES (${userId}, 'creator', '2025-01-01')
          `;
        }
      }
      const { token } = await sessions.signIn({ userId, method: 'twitch', presentedToken: null });
      signedIn.set(name, `${SESSION_COOKIE_NAME}=${token}`);
    }
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await web.webSql().end({ timeout: 5 });
    vi.unstubAllEnvs();
  });
  beforeEach(async () => {
    await db.sql`TRUNCATE account_sightings`;
  });

  /** Opens an address through the proxy and waits for what it writes beside the page. */
  const open = async (
    path: string,
    cookie: string | undefined,
    { headers = {}, method = 'GET' }: { headers?: Record<string, string>; method?: string } = {},
  ) => {
    const waiting: Promise<unknown>[] = [];
    const response = await web.proxy(
      new NextRequest(`${ORIGIN}${path}`, {
        method,
        headers: { [IP_HEADER]: ADDRESS, ...(cookie ? { cookie } : {}), ...headers },
      }),
      { waitUntil: (promise: Promise<unknown>) => void waiting.push(promise) },
    );
    await Promise.all(waiting);
    return { response, cookies: response.headers.getSetCookie() };
  };
  const sightings = () => db.sql<{ user_id: string; kind: string; value_hash: string }[]>`
    SELECT user_id, kind, value_hash, key_version FROM account_sightings ORDER BY kind, id
  `;

  it('keeps the time zone that a creator’s browser names, for what we count by their day', async () => {
    const maya = signedIn.get('maya') ?? '';
    const zones = () => db.sql`
      SELECT c.handle, s.time_zone FROM dashboard_settings s JOIN creators c ON c.id = s.creator_id
    `;
    await open('/dashboard', maya);
    await open('/dashboard/money', `${signedIn.get('buyer') ?? ''}; tz=Europe/Stockholm`);
    expect(await zones()).toEqual([]);
    await open('/dashboard', `${maya}; tz=Europe/Stockholm`);
    expect(await zones()).toEqual([{ handle: 'maya', time_zone: 'Europe/Stockholm' }]);
    // The page opens all the same, whatever the cookie says.
    const odd = await open('/dashboard', `${maya}; tz=Not/A_Zone`);
    expect(odd.response.headers.get('x-middleware-next')).toBe('1');
  });

  it('notes whoever came with the code of an email as well, but keeps no time zone of theirs', async () => {
    const userId = users.get('maya') ?? '';
    const zone = async () => {
      const [row] = await db.sql<{ zone: string | null }[]>`
        SELECT s.time_zone AS zone FROM dashboard_settings s JOIN creators c ON c.id = s.creator_id
        WHERE c.user_id = ${userId}
      `;
      return row?.zone;
    };
    const before = await zone();
    const { token } = await createSessionStore(db.sql).signIn({ userId, method: 'email_code' });
    await open('/dashboard', `${SESSION_COOKIE_NAME}=${token}; tz=Asia/Dubai`);
    expect((await sightings()).map((one) => [one.user_id, one.kind])).toEqual([
      ...[
        [userId, 'device'],
        [userId, 'ip'],
      ],
    ]);
    expect(await zone()).toBe(before);
  });

  it('notes the browser and the network, and gives the browser its ID once', async () => {
    const maya = signedIn.get('maya') ?? '';
    const first = await open('/dashboard', maya);
    expect(first.response.headers.get('x-middleware-next')).toBe('1');
    expect(first.cookies).toEqual([
      expect.stringMatching(
        /^__Host-sp_device=[\w-]{22}; Path=\/; Max-Age=7776000; HttpOnly; Secure; SameSite=Lax$/,
      ),
    ]);
    const device = first.cookies[0]?.split(';')[0] ?? '';
    const id = device.split('=')[1] ?? '';
    const ip = hashIp(loadKeyrings().ipHash, ADDRESS);
    const expected = [
      { user_id: users.get('maya'), kind: 'device', value_hash: deviceHash(id), key_version: null },
      { user_id: users.get('maya'), kind: 'ip', value_hash: ip.hash, key_version: ip.keyVersion },
    ];
    expect(await sightings()).toEqual(expected);
    // Neither the number nor the address is kept.
    expect(JSON.stringify(await db.sql`SELECT * FROM account_sightings`)).not.toMatch(
      new RegExp(`${id}|203\\.0\\.113`),
    );

    // The other pages, the same day: nothing to add, and the cookie's 90 days are not extended.
    for (const path of ['/dashboard', '/dashboard/settings', '/dashboard/money?_rsc=x1']) {
      expect((await open(path, `${maya}; ${device}`)).cookies).toEqual([]);
    }
    expect(await sightings()).toEqual(expected);
  });

  it('notes another network, and a browser that somebody else used before', async () => {
    const cookie = `${signedIn.get('maya') ?? ''}; ${DEVICE_COOKIE_NAME}=${newDeviceId()}`;
    await open('/dashboard', cookie);
    await open('/dashboard', cookie, { headers: { [IP_HEADER]: '198.51.100.4' } });
    expect((await sightings()).map((row) => row.kind)).toEqual(['device', 'ip', 'ip']);
  });

  it('gives no ID to anybody without a dashboard, and notes nothing', async () => {
    const session = `${SESSION_COOKIE_NAME}=${'x'.repeat(43)}`;
    for (const [who, cookie] of [
      ['a visitor', undefined],
      ['a session that is not one', session],
      ...['buyer', 'nocode', 'noterms', 'closed'].map((name) => [name, signedIn.get(name)]),
    ] as const) {
      const { response, cookies } = await open('/dashboard', cookie);
      expect(response.headers.get('x-middleware-next'), who).toBe('1');
      expect(cookies, who).toEqual([]);
    }
    expect(await sightings()).toEqual([]);
  });

  it('notes the dashboard and no other page', async () => {
    const maya = signedIn.get('maya') ?? '';
    for (const path of ['/', '/games/horror', '/join', '/console', '/dashboards', '/c/maya']) {
      const { cookies } = await open(path, maya);
      expect(cookies.join(), path).not.toContain(DEVICE_COOKIE_NAME);
    }
    await open('/dashboard', maya, { headers: { 'sec-purpose': 'prefetch' } });
    // The pictures of the Content page come from under the same address.
    const picture = await open('/dashboard/content/videos/dQw4w9WgXcQ', maya, {
      headers: { 'sec-fetch-dest': 'image' },
    });
    expect(picture.cookies).toEqual([]);
    await open('/dashboard', maya, { method: 'HEAD' });
    await open('/dashboard', maya, {
      method: 'POST',
      headers: { origin: 'https://streamerpay.example', 'sec-fetch-site': 'same-origin' },
    });
    expect(await sightings()).toEqual([]);
  });

  it('never keeps the page from opening', async () => {
    const lines: string[] = [];
    const logger = {
      child: () => logger,
      error: (fields: object, message: string) => lines.push(JSON.stringify([fields, message])),
    };
    const down = postgres('postgres://nobody@127.0.0.1:1/none', { connect_timeout: 1 });
    const request = new NextRequest(`${ORIGIN}/dashboard`, {
      headers: { [IP_HEADER]: ADDRESS, cookie: signedIn.get('maya') ?? '' },
    });
    const deps = {
      sql: () => down,
      sessions: web.webSessionStore,
      ipHash: () => loadKeyrings().ipHash,
    };
    const noted = await web.noteSighting(request, { deps, logger: logger as never });
    expect(noted).toBeNull();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('sighting.note_failed');
    expect(lines[0]).not.toContain(ADDRESS);
    await down.end({ timeout: 1 });
  });
});
