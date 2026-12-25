import { DEVICE_ID_ON_VISITS, ROUTE_LIMITS, type SessionMethod } from '@sp/config';
import { migrate, usableCodes } from '@sp/db';
import {
  CODE_COOKIE_NAME,
  DEVICE_COOKIE_NAME,
  deviceHash,
  generateKeyEntry,
  hashIp,
  loadKeyrings,
  newDeviceId,
  parseKeyring,
  readCodeCookie,
  SESSION_COOKIE_NAME,
  type Keyring,
} from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import { NextRequest } from 'next/server';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { seedStoreCreators } from './e2e/support/store-creators';
import type { followCodeLink, FollowedLink } from './lib/creator-code';
import type { webSessionStore, webSql } from './lib/db';
import type { logVisit } from './lib/visits';
import type { proxy } from './proxy';
import { storePrice } from './storefront/price';

/**
 * The visit log (plan 9.3, 10.6, T10) from the landing itself: the real proxy, with the app's
 * database role, for links to a game's page and to `/c/<handle>`.
 */

const ORIGIN = 'https://streamerpay.example';
const CHROME =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';
const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0';
/** What a browser says when a person opens a page. */
const PERSON = { 'user-agent': CHROME, 'sec-fetch-dest': 'document', accept: 'text/html' };
const IP_HEADER = 'x-test-client-ip';
const ADDRESS = '203.0.113.9';
/** Addresses are hashed with another key every month, and the one before is kept (10.6). */
const OLD_KEY = generateKeyEntry(3);

/** Loaded once the settings below are in place. */
interface Modules {
  proxy: typeof proxy;
  webSql: typeof webSql;
  webSessionStore: typeof webSessionStore;
  followCodeLink: typeof followCodeLink;
  logVisit: typeof logVisit;
}

describe('the visit log (plan 9.3, 10.6)', () => {
  const db = useTestDatabase();
  let web: Modules;

  beforeAll(async () => {
    await migrate(db.url);
    await seedStoreCreators(db.sql);
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('LOG_LEVEL', 'fatal');
    vi.stubEnv('TRUSTED_PROXY_HEADER', IP_HEADER);
    vi.stubEnv('IP_HASH_KEYS', `${generateKeyEntry(4)},${OLD_KEY}`);
    vi.stubEnv('ACCOUNT_HASH_KEYS', generateKeyEntry(1));
    vi.stubEnv('SEALING_KEYS', generateKeyEntry(1));
    const url = new URL(db.url);
    url.searchParams.set('options', '-c role=sp_app');
    vi.stubEnv('DATABASE_URL', url.toString());
    vi.resetModules();
    web = {
      ...(await import('./proxy')),
      ...(await import('./lib/db')),
      ...(await import('./lib/creator-code')),
      ...(await import('./lib/visits')),
    };
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await web.webSql().end({ timeout: 5 });
    vi.unstubAllEnvs();
  });
  beforeEach(async () => {
    await db.sql`TRUNCATE visits, rate_limit_hits`;
  });

  const requestFor = (path: string, headers: Record<string, string>, method = 'GET') =>
    new NextRequest(`${ORIGIN}${path}`, {
      method,
      headers: { ...PERSON, [IP_HEADER]: ADDRESS, ...headers },
    });
  /** The Cookie header a browser sends once it has taken these Set-Cookie values. */
  const holding = (setCookies: readonly string[]) => ({
    cookie: setCookies.map((cookie) => cookie.split(';')[0]).join('; '),
  });

  /** Opens an address as somebody's browser would, through the proxy, and waits for the log. */
  const open = async (path: string, headers: Record<string, string> = {}, method = 'GET') => {
    const waiting: Promise<unknown>[] = [];
    const response = await web.proxy(requestFor(path, headers, method), {
      waitUntil: (promise: Promise<unknown>) => void waiting.push(promise),
    });
    await Promise.all(waiting);
    const cookies = response.headers.getSetCookie();
    return { response, cookies, held: holding(cookies) };
  };
  /** The same opening with the device ID on, as plan 10.6 has it. */
  const openWithId = async (path: string, headers: Record<string, string> = {}, method = 'GET') => {
    const request = requestFor(path, headers, method);
    const link = await web.followCodeLink(request);
    const visit = link && web.logVisit(request, link, { deviceId: true });
    await visit?.done;
    const cookies = visit?.setCookie ? [visit.setCookie] : [];
    return { cookies, held: holding(cookies) };
  };

  interface Row {
    code: string;
    tag: string | null;
    game: string | null;
    family: string;
    device: string | null;
  }
  const visits = () => db.sql<Row[]>`
    SELECT c.code, v.tracking_tag AS tag, g.slug AS game, v.browser_family AS family,
      v.device_hash AS device
    FROM visits v JOIN creator_codes c ON c.id = v.code_id LEFT JOIN games g ON g.id = v.game_id
    ORDER BY v.id
  `;
  const none = { family: 'chrome', device: null };

  it('logs a link opened by a person, by code, tag and game', async () => {
    const { response, cookies } = await open('/games/horror?code=maya&s=video-12');
    expect(response.headers.get('x-middleware-next')).toBe('1');
    expect(cookies).toHaveLength(1);
    expect(readCodeCookie(holding(cookies).cookie)).toMatchObject({ code: 'MAYA' });
    expect(await visits()).toEqual([{ code: 'MAYA', tag: 'video-12', game: 'horror', ...none }]);
  });

  it('logs a streamer’s own page with the same logger, and applies their code', async () => {
    const { held } = await open('/c/maya?s=profile');
    expect(readCodeCookie(held.cookie)).toEqual({ code: 'MAYA', source: 'link', tag: 'profile' });
    await open('/c/Alex/');
    expect(await visits()).toEqual([
      { code: 'MAYA', tag: 'profile', game: null, ...none },
      { code: 'ALEX', tag: null, game: null, ...none },
    ]);
    // Nobody's page, a suspended streamer's, and addresses that are no streamer's page.
    for (const path of ['/c/nobody', '/c/sam', '/c/x', '/c', '/c/maya/more']) await open(path);
    expect(await visits()).toHaveLength(2);
  });

  it('counts a streamer’s page and the game opened from it as one visit (9.3)', async () => {
    const { held } = await open('/c/maya?s=profile', { 'sec-fetch-site': 'cross-site' });
    const step = '/games/horror?code=MAYA&s=profile';
    await open(step, { ...held, 'sec-fetch-site': 'same-origin' });
    // “Use MAYA instead” comes back to her page, whose first opening counted already.
    await open('/c/maya', { ...held, 'sec-fetch-site': 'same-origin' });
    expect(await visits()).toEqual([{ code: 'MAYA', tag: 'profile', game: null, ...none }]);
    // The same address from a chat, a bookmark or another site is a link of its own.
    for (const [at, from] of ['cross-site', 'none', 'same-site'].entries()) {
      await open(step, { 'sec-fetch-site': from, [IP_HEADER]: `198.51.100.${at + 1}` });
    }
    expect(await visits()).toHaveLength(4);
  });

  it('gives and reads no device ID until the cookie decision allows it (M1a.44)', async () => {
    expect(DEVICE_ID_ON_VISITS).toBe(false);
    // The dashboard may have given this browser one (M1a.33).
    const own = { cookie: `${DEVICE_COOKIE_NAME}=${newDeviceId()}` };
    for (const headers of [{}, own]) {
      const { cookies } = await open('/games/horror?code=MAYA', headers);
      expect(cookies.map((cookie) => cookie.split('=')[0])).toEqual([CODE_COOKIE_NAME]);
    }
    expect(await visits()).toEqual([{ code: 'MAYA', tag: null, game: 'horror', ...none }]);
  });

  it('keeps nothing that names the visitor (10.6)', async () => {
    await open('/games/horror?code=MAYA&utm_source=mail&email=x@example.com', {
      referer: 'https://www.twitch.tv/maya',
      'accept-language': 'sv-SE',
      cookie: 'tz=Europe/Stockholm',
    });
    const { held } = await openWithId('/games/szr?code=MAYA');
    const rows = await db.sql`SELECT * FROM visits ORDER BY id`;
    const { hash, keyVersion } = hashIp(loadKeyrings().ipHash, ADDRESS);
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual([
        'browser_family',
        'code_id',
        'device_hash',
        'from_viewer',
        'game_id',
        'id',
        'ip_hmac',
        'key_version',
        'occurred_at',
        'tracking_tag',
      ]);
      expect(row).toMatchObject({ ip_hmac: hash, key_version: keyVersion });
      expect((row.occurred_at as Date).getTime() % 60_000).toBe(0);
    }
    const kept = JSON.stringify(rows);
    const device = held.cookie.split('=')[1] ?? '';
    expect(rows.map((row) => row.device_hash)).toEqual([null, deviceHash(device)]);
    for (const secret of [
      '203.0.113',
      'Windows',
      'twitch.tv',
      'sv-SE',
      'Stockholm',
      'example.com',
      device,
    ]) {
      expect(kept).not.toContain(secret);
    }
  });

  describe.each([
    ['with no device ID', false],
    ['with a device ID', true],
  ])('%s', (_, deviceId) => {
    const go = (path: string, headers?: Record<string, string>, method?: string) =>
      deviceId ? openWithId(path, headers, method) : open(path, headers, method);

    it('does not count a reload, a second tab, a prefetch, a link preview or a frame', async () => {
      const path = '/games/horror?code=MAYA';
      const { held } = await go(path);
      await go(path, { ...held, 'cache-control': 'max-age=0' });
      await go(path, { ...held, 'cache-control': 'no-cache' });
      await go(path, held);
      // A browser that kept no cookie, reloading.
      await go(path, { 'cache-control': 'max-age=0' });
      const others = { [IP_HEADER]: '203.0.113.77' };
      for (const headers of [
        { 'sec-purpose': 'prefetch;prerender' },
        { purpose: 'prefetch' },
        { 'sec-fetch-dest': 'iframe' },
        { 'sec-fetch-dest': 'empty' },
        { 'user-agent': 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)' },
        { 'user-agent': 'WhatsApp/2.24.20.89 A' },
        { 'user-agent': '' },
      ] as Record<string, string>[]) {
        const { cookies } = await go(path, { ...others, ...headers });
        expect(cookies.join(), JSON.stringify(headers)).not.toContain(DEVICE_COOKIE_NAME);
      }
      await go(path, others, 'HEAD');
      expect(await visits()).toHaveLength(1);
      // Two other people: one somewhere else, one at the same address with another browser.
      await go(path, others);
      await go(path, { 'user-agent': FIREFOX });
      expect(await visits()).toHaveLength(3);
    });

    it('logs only what a buyer could use: a real code on a game that is ours', async () => {
      for (const path of [
        '/games/horror?code=NOBODY',
        '/games/horror?code=SAM',
        '/games/horror?code=MAYA&code=ALEX',
        '/games/nope?code=MAYA',
        '/games/horror',
        '/?code=MAYA',
      ]) {
        await go(path);
      }
      expect(await visits()).toEqual([]);
    });

    it('counts a link for its own streamer, whichever code the buyer keeps (T11)', async () => {
      const first = await open('/games/horror?code=MAYA');
      await db.sql`TRUNCATE visits`;
      await go('/games/horror?code=ALEX&s=clip', first.held);
      expect((await visits()).map(({ code, tag }) => [code, tag])).toEqual([['ALEX', 'clip']]);
    });
  });

  describe('whether a viewer opened a link, or its streamer (10.3, 12.2, P18)', () => {
    /** The Cookie header of a browser on which this creator is signed in. */
    const signedIn = async (handle: string, method: SessionMethod = 'twitch') => {
      const [creator] = await db.sql<{ userId: string }[]>`
        SELECT user_id AS "userId" FROM creators WHERE handle = ${handle}
      `;
      const { token } = await web.webSessionStore().signIn({
        ...{ userId: creator?.userId ?? '', method, presentedToken: null },
      });
      return { cookie: `${SESSION_COOKIE_NAME}=${token}` };
    };
    const byViewer = async () => {
      const rows = await db.sql<{ viewer: boolean }[]>`
        SELECT from_viewer AS viewer FROM visits ORDER BY id
      `;
      return rows.map(({ viewer }) => viewer);
    };
    /** Their dashboard was opened from `ip` yesterday, with the address hashed under `keys`. */
    const dashboardFrom = async (ip: string, keys: Keyring) => {
      const { hash, keyVersion } = hashIp(keys, ip);
      await db.sql`
        INSERT INTO account_sightings (user_id, kind, value_hash, key_version, seen_at)
        SELECT user_id, 'ip', ${hash}, ${keyVersion}, now() - interval '1 day'
        FROM creators WHERE handle = 'maya'
      `;
    };

    it('is told by who is signed in', async () => {
      await open('/games/horror?code=MAYA');
      await open('/games/szr?code=MAYA', await signedIn('maya'));
      await open('/c/maya', await signedIn('maya', 'email_code'));
      // Another streamer is a viewer of hers, and so is somebody who is signed in no longer.
      await open('/games/cozy?code=MAYA', await signedIn('alex'));
      await open('/games/horror?code=MAYA_OLD', {
        cookie: `${SESSION_COOKIE_NAME}=${'x'.repeat(43)}`,
      });
      expect(await byViewer()).toEqual([true, false, false, true, true]);
    });

    it('is told by where their dashboard was opened from, across a change of keys', async () => {
      const lastMonth = parseKeyring(OLD_KEY, { min: 32, max: 64 }, 'IP_HASH_KEYS');
      await dashboardFrom('198.51.100.40', loadKeyrings().ipHash);
      await dashboardFrom('198.51.100.41', lastMonth);
      for (const ip of ['198.51.100.40', '198.51.100.41', '198.51.100.42']) {
        await open('/games/horror?code=MAYA', { [IP_HEADER]: ip });
      }
      expect(await byViewer()).toEqual([false, false, true]);
    });
  });

  describe('a device ID on visits, as plan 10.6 has it', () => {
    it('is given once, and only its hash is stored', async () => {
      const first = await openWithId('/games/horror?code=MAYA');
      expect(first.cookies).toEqual([
        expect.stringMatching(
          /^__Host-sp_device=[\w-]{22}; Path=\/; Max-Age=7776000; HttpOnly; Secure; SameSite=Lax$/,
        ),
      ]);
      const again = await openWithId('/games/szr?code=MAYA', first.held);
      expect(again.cookies).toEqual([]);
      const hash = deviceHash(first.held.cookie.split('=')[1] ?? '');
      expect((await visits()).map((visit) => visit.device)).toEqual([hash, hash]);
      // Anything else under that name is not one of ours.
      const other = await openWithId('/games/szr?code=MAYA', {
        cookie: `${DEVICE_COOKIE_NAME}=not-ours`,
      });
      expect(other.cookies).toHaveLength(1);
    });

    it('tells viewers apart who share an address and a browser', async () => {
      for (let i = 0; i < 3; i += 1) await openWithId('/games/horror?code=MAYA');
      expect(await visits()).toHaveLength(3);
    });
  });

  it('T10 a tag never changes the code, the price or whose sale it is', async () => {
    const [maya] = await usableCodes(db.sql, ['MAYA']);
    const tags = ['', 'video-12', 'ALEX', 'a'.repeat(64), 'a'.repeat(65), '<b>', '&code=ALEX', ' '];
    for (const [index, tag] of tags.entries()) {
      const path = `/games/horror?code=MAYA${tag && `&s=${encodeURIComponent(tag)}`}`;
      const { response } = await open(path, { [IP_HEADER]: `198.51.100.${index + 1}` });
      const applied = readCodeCookie(response.headers.get('x-middleware-request-cookie'));
      expect(applied, tag).toMatchObject({ code: 'MAYA', source: 'link' });
      const [credited] = await usableCodes(db.sql, [applied?.code ?? '']);
      expect(credited, tag).toEqual(maya);
      expect(storePrice(2999n, applied && 1000).toPay, tag).toBe('$26.99');
    }
    // A tag cannot loosen another link's code either.
    const { held } = await open('/games/horror?code=MAYA&s=one');
    const { response } = await open('/games/horror?code=ALEX&s=MAYA', held);
    expect(readCodeCookie(response.headers.get('x-middleware-request-cookie'))).toEqual({
      code: 'MAYA',
      source: 'link',
      tag: 'one',
    });
    // Each visit has its tag, or none when it could not be one of ours.
    expect((await visits()).map(({ code, tag }) => [code, tag])).toEqual([
      ['MAYA', null],
      ['MAYA', 'video-12'],
      ['MAYA', 'ALEX'],
      ['MAYA', 'a'.repeat(64)],
      ['MAYA', null],
      ['MAYA', null],
      ['MAYA', null],
      ['MAYA', null],
      ['MAYA', 'one'],
      ['ALEX', 'MAYA'],
    ]);
  });

  it('stops logging one address at its limit, and still opens the page', async () => {
    const { limit } = ROUTE_LIMITS['visit.log'].ip;
    await open('/games/horror?code=MAYA&s=first');
    await db.sql`UPDATE rate_limit_hits SET count = ${limit}`;
    const { response, held } = await open('/games/horror?code=MAYA&s=second');
    expect(response.headers.get('x-middleware-next')).toBe('1');
    expect(readCodeCookie(held.cookie)).toMatchObject({ code: 'MAYA', tag: 'second' });
    // Another address goes on.
    await open('/games/horror?code=MAYA&s=third', { [IP_HEADER]: '203.0.113.10' });
    expect((await visits()).map((visit) => visit.tag)).toEqual(['first', 'third']);
  });

  describe('when it cannot be written', () => {
    const link: FollowedLink = {
      code: { id: '00000000-0000-7000-8000-000000000000', code: 'MAYA', creatorId: 'x' },
      tag: null,
      gameSlug: 'horror',
      applied: null,
    };
    const request = { headers: new Headers({ ...PERSON, [IP_HEADER]: ADDRESS }) };
    const ipHash = () => loadKeyrings().ipHash;

    it('is given up without a sound to the visitor, and says so in our log', async () => {
      const lines: string[] = [];
      const { webLogger } = await import('./lib/log');
      const logger = webLogger('error', { write: (line: string) => void lines.push(line) });
      const visit = web.logVisit(request, link, {
        logger,
        deps: {
          sql: () => {
            throw new Error('no database');
          },
          limiter: () => ({ check: async () => ({ allowed: true }) }),
          sessions: web.webSessionStore,
          ipHash,
        },
      });
      await expect(visit?.done).resolves.toBeUndefined();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('visit.log_failed');
      expect(lines[0]).not.toContain('203.0.113');
      expect(lines[0]).not.toContain('Chrome');
    });

    it('never holds the page up: the answer does not wait for the log', async () => {
      // A database that never answers the limiter's question.
      const visit = web.logVisit(request, link, {
        deps: {
          sql: () => db.sql,
          limiter: () => ({ check: () => new Promise(() => undefined) }),
          sessions: web.webSessionStore,
          ipHash,
        },
      });
      const settled = await Promise.race([visit?.done.then(() => true), Promise.resolve(false)]);
      expect(settled).toBe(false);

      // And through the proxy: every visit waits for a table that somebody holds.
      const admin = postgres(db.url, { max: 1, onnotice: () => undefined });
      const waiting: Promise<unknown>[] = [];
      try {
        await admin.begin(async (tx) => {
          await tx`LOCK TABLE visits IN ACCESS EXCLUSIVE MODE`;
          const response = await web.proxy(requestFor('/games/horror?code=MAYA', {}), {
            waitUntil: (promise: Promise<unknown>) => void waiting.push(promise),
          });
          expect(readCodeCookie(holding(response.headers.getSetCookie()).cookie)).not.toBeNull();
          expect(waiting).toHaveLength(1);
        });
      } finally {
        await admin.end({ timeout: 5 });
      }
      await Promise.all(waiting);
      expect(await visits()).toHaveLength(1);
    });
  });
});
