import { Writable } from 'node:stream';

import {
  createSessionStore,
  migrate,
  overlayOfToken,
  renewOverlayAddress,
  type SessionStore,
} from '@sp/db';
import {
  generateKeyEntry,
  OVERLAY_SECRET_PATTERN,
  parseKeyring,
  SESSION_COOKIE_NAME,
  type Keyring,
} from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { webLogger } from './lib/log';
import { overlayRoutes } from './lib/overlay';

/** A creator's overlay address from their dashboard (plan 9.7, T39), as the app. */
describe("the overlay's address in the dashboard", () => {
  const db = useTestDatabase();
  const ring = () => parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
  const sealing = ring();
  const NOW = new Date('2027-03-01T10:00:00Z');
  let app: postgres.Sql;
  let sessions: SessionStore;
  const lines: string[] = [];
  const logger = webLogger(
    'trace',
    new Writable({
      write(chunk: Buffer, _encoding, done) {
        lines.push(chunk.toString());
        done();
      },
    }),
  );

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    sessions = createSessionStore(app, { clock: () => NOW });
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(() => app.end({ timeout: 5 }));

  const routes = (keys: Keyring = sealing) =>
    overlayRoutes(() => ({
      ...{ sql: app, sessions, sealing: keys, logger, clock: () => NOW },
      origin: 'https://streamerpay.example',
    }));
  const post = (cookie: string | null) =>
    new Request('https://streamerpay.example/dashboard/tools/overlay/address', {
      method: 'POST',
      ...(cookie ? { headers: { cookie } } : {}),
    });

  let made = 0;
  /** Somebody who is signed in, with a dashboard unless `kind` says otherwise. */
  async function someone(kind: 'creator' | 'joining' | 'buyer' = 'creator') {
    const name = `tools_${(made += 1)}`;
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized)
      VALUES (${`${name}@example.com`}, ${`${name}@example.com`}) RETURNING id
    `;
    const userId = user?.id ?? '';
    if (kind !== 'buyer') {
      await db.sql`
        WITH c AS (INSERT INTO creators (user_id, handle) VALUES (${userId}, ${name}) RETURNING id)
        INSERT INTO creator_codes (creator_id, code, is_primary)
        SELECT id, ${name.toUpperCase()}, true FROM c
      `;
    }
    if (kind === 'creator') {
      await db.sql`
        INSERT INTO terms_acceptances (user_id, document, version)
        VALUES (${userId}, 'creator', '1.0')
      `;
    }
    const { token } = await sessions.signIn({ userId, method: 'twitch', presentedToken: null });
    const [creator] = await db.sql<{ id: string }[]>`
      SELECT id FROM creators WHERE user_id = ${userId}
    `;
    return { cookie: `${SESSION_COOKIE_NAME}=${token}`, creatorId: creator?.id ?? '' };
  }
  const urlOf = async (response: Response) => {
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    return ((await response.json()) as { url: string }).url;
  };
  const refusal = async (response: Response) => [
    response.status,
    ((await response.json()) as { error: { code: string } }).error.code,
  ];

  it('is for a signed-in creator with a dashboard', async () => {
    for (const cookie of [
      null,
      (await someone('buyer')).cookie,
      (await someone('joining')).cookie,
    ]) {
      const { address, renew } = routes();
      expect(await refusal(await address(post(cookie)))).toEqual([401, 'signed_out']);
      expect(await refusal(await renew(post(cookie)))).toEqual([401, 'signed_out']);
    }
    expect(await db.sql`SELECT 1 FROM overlay_tokens`).toHaveLength(0);
  });

  it('is there from the first press of "Copy", and stays the same', async () => {
    const [maya, tom] = [await someone(), await someone()];
    const { address } = routes();
    const url = await urlOf(await address(post(maya.cookie)));
    expect(url).toMatch(/^https:\/\/streamerpay\.example\/o#spo_[A-Za-z0-9_-]{43}$/);
    expect(await urlOf(await address(post(maya.cookie)))).toBe(url);
    expect(await urlOf(await address(post(tom.cookie)))).not.toBe(url);
    const token = new URL(url).hash.slice(1);
    expect(await overlayOfToken(app, token)).toMatchObject({ creatorId: maya.creatorId });
  });

  it('is another one after "Regenerate", and the old one is closed', async () => {
    const maya = await someone();
    const { address, renew } = routes();
    const old = await urlOf(await address(post(maya.cookie)));
    const renewed = await renew(post(maya.cookie));
    expect([renewed.status, renewed.headers.get('cache-control')]).toEqual([204, 'no-store']);
    const next = await urlOf(await address(post(maya.cookie)));
    expect(next).not.toBe(old);
    expect(await overlayOfToken(app, new URL(old).hash.slice(1))).toBeNull();
  });

  it('says so when it cannot be shown any more, and "Regenerate" helps', async () => {
    const maya = await someone();
    await renewOverlayAddress(app, { creatorId: maya.creatorId, sealing, now: NOW });
    const { address, renew } = routes(ring());
    expect(await refusal(await address(post(maya.cookie)))).toEqual([409, 'address_gone']);
    expect((await renew(post(maya.cookie))).status).toBe(204);
    await urlOf(await address(post(maya.cookie)));
  });

  it('AT-37 is in no line of the log', async () => {
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join('')).toContain('overlay.address_renewed');
    expect(lines.join('').match(OVERLAY_SECRET_PATTERN)).toBeNull();
  });
});
