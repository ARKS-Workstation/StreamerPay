import { TWITCH_PLAYER_ORIGIN } from '@sp/config';
import { migrate } from '@sp/db';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { seedStoreCreators } from './e2e/support/store-creators';
import { contentSecurityPolicy } from './lib/security-headers';

/**
 * Twitch's player comes from Twitch (plan 9.9), so the content security policy opens for its frame,
 * on the page of a streamer who is live and on no other. Through the real proxy, as the app role.
 */
describe('the policy of a live streamer’s page', () => {
  const db = useTestDatabase();
  const clients: { end(options: { timeout: number }): Promise<void> }[] = [];
  let maya = '';

  beforeAll(async () => {
    await migrate(db.url);
    maya = (await seedStoreCreators(db.sql)).maya.creatorId;
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });
  afterAll(async () => {
    await Promise.all(clients.map((client) => client.end({ timeout: 5 })));
  });

  /** The web app with these settings; returns the policy at a path, its nonce written as `n`. */
  async function server(env: Record<string, string> = {}) {
    vi.resetModules();
    const url = new URL(db.url);
    url.searchParams.set('options', '-c role=sp_app');
    for (const [name, value] of Object.entries({
      APP_ENV: 'test',
      LOG_LEVEL: 'fatal',
      PUBLIC_ORIGIN: 'https://streamerpay.example',
      DATABASE_URL: url.toString(),
      ...env,
    })) {
      vi.stubEnv(name, value);
    }
    const { proxy } = await import('./proxy');
    clients.push((await import('./lib/db')).webSql());
    return async (path: string) => {
      const response = await proxy(new NextRequest(`https://streamerpay.example${path}`));
      const said = response.headers.get('content-security-policy') ?? '';
      return said.replace(/'nonce-[^']+'/g, "'nonce-n'");
    };
  }
  const live = (isLive: boolean) => db.sql`
    INSERT INTO live_status (creator_id, platform, is_live, since)
    VALUES (${maya}, 'twitch', ${isLive}, now())
    ON CONFLICT (creator_id, platform) DO UPDATE SET is_live = ${isLive}
  `;
  const plain = contentSecurityPolicy('n', false);

  it('opens for the player’s frame while they are live, and for nothing else of Twitch’s', async () => {
    const policy = await server();
    await live(false);
    expect(await policy('/c/maya')).toBe(plain);
    await live(true);
    const opened = await policy('/c/maya?s=profile');
    expect(opened).toContain(` frame-src 'self' ${TWITCH_PLAYER_ORIGIN};`);
    // Take that away and it is the policy every page has.
    expect(opened.replace(` frame-src 'self' ${TWITCH_PLAYER_ORIGIN};`, '')).toBe(plain);
    expect(await policy('/c/Maya/')).toBe(opened);
    // Her page alone: not her pictures, nobody else's page, and no other page of ours.
    for (const path of [
      '/c/maya/avatar',
      '/c/maya/preview',
      '/c/maya/videos/x',
      '/c/alex',
      '/c/sam',
      '/c/nobody',
      '/',
      '/games',
      '/join',
      '/dashboard',
      '/console',
    ]) {
      expect(await policy(path), path).toBe(plain);
    }
  });

  it('closes when their page is taken down, or they are suspended', async () => {
    const policy = await server();
    await live(true);
    try {
      await db.sql`UPDATE creators SET status = 'suspended' WHERE id = ${maya}`;
      expect(await policy('/c/maya')).toBe(plain);
      await db.sql`UPDATE creators SET status = 'active' WHERE id = ${maya}`;
      await db.sql`
        INSERT INTO page_takedowns (creator_id, part, reason, taken_down_by, taken_down_at)
        SELECT ${maya}, 'page', 'Reported.', user_id, now() FROM creators WHERE id = ${maya}
      `;
      expect(await policy('/c/maya')).toBe(plain);
    } finally {
      await db.sql`UPDATE creators SET status = 'active' WHERE id = ${maya}`;
      await db.sql`DELETE FROM page_takedowns`;
    }
  });

  it('stays closed when the database does not answer', async () => {
    const policy = await server({ DATABASE_URL: 'postgres://nobody@127.0.0.1:1/none' });
    expect(await policy('/c/maya')).toBe(plain);
  });

  it('follows the UI checks’ stand-in, which production refuses', async () => {
    const policy = await server({ TWITCH_PLAYER_ORIGIN: 'http://localhost:3155/' });
    await live(true);
    const opened = await policy('/c/maya');
    expect(opened).toContain("frame-src 'self' http://localhost:3155;");
    expect(opened).not.toContain(TWITCH_PLAYER_ORIGIN);
  });
});

describe('the player’s address', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('names the channel, and our domain as the parent that Twitch asks for', async () => {
    vi.resetModules();
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('PUBLIC_ORIGIN', 'https://streamerpay.example:8443');
    vi.stubEnv('DATABASE_URL', 'postgres://nobody@127.0.0.1:1/none');
    const { playerUrl } = await import('./lib/live-player');
    const url = new URL(playerUrl('maya_plays'));
    expect(url.origin).toBe('https://player.twitch.tv');
    expect(url.pathname).toBe('/');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      channel: 'maya_plays',
      // The domain without its port, as Twitch reads it.
      parent: 'streamerpay.example',
      autoplay: 'true',
    });
  });
});
