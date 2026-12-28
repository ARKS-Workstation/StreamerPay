import { Writable } from 'node:stream';

import { ROUTE_LIMITS } from '@sp/config';
import {
  createRateLimiter,
  createSessionStore,
  migrate,
  overlayOfToken,
  overlaySettings,
  overlayState,
  renewOverlayAddress,
  type SessionStore,
} from '@sp/db';
import {
  generateKeyEntry,
  hashSessionToken,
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

/** A creator's overlay as their dashboard handles it (plan 9.7, T39), as the app. */
describe('the overlay in the dashboard', () => {
  const db = useTestDatabase();
  const ring = () => parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
  const sealing = ring();
  const NOW = new Date('2027-03-01T10:00:00Z');
  let app: postgres.Sql;
  let sessions: SessionStore;
  /** A founder has the switch for alerts off. */
  let paused = false;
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
      limiter: createRateLimiter(app, (scope, value) => hashSessionToken(`${scope}:${value}`)),
      switches: { isPaused: (name) => Promise.resolve(paused && name === 'overlay_alerts') },
    }));
  const post = (cookie: string | null, body?: unknown) =>
    new Request('https://streamerpay.example/dashboard/tools/overlay/address', {
      method: 'POST',
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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
      for (const route of Object.values(routes())) {
        expect(await refusal(await route(post(cookie, { calm: true })))).toEqual([
          401,
          'signed_out',
        ]);
      }
    }
    for (const table of ['overlay_tokens', 'overlay_settings', 'sale_events']) {
      expect(await db.sql`SELECT 1 FROM ${db.sql(table)}`).toHaveLength(0);
    }
  });

  it('has an address from the first press of "Copy", which stays the same', async () => {
    const [maya, tom] = [await someone(), await someone()];
    const { address } = routes();
    const url = await urlOf(await address(post(maya.cookie)));
    expect(url).toMatch(/^https:\/\/streamerpay\.example\/o#spo_[A-Za-z0-9_-]{43}$/);
    expect(await urlOf(await address(post(maya.cookie)))).toBe(url);
    expect(await urlOf(await address(post(tom.cookie)))).not.toBe(url);
    const token = new URL(url).hash.slice(1);
    expect(await overlayOfToken(app, token)).toMatchObject({ creatorId: maya.creatorId });
  });

  it('has another one after "Regenerate", and the old one is closed', async () => {
    const maya = await someone();
    const { address, renew } = routes();
    const old = await urlOf(await address(post(maya.cookie)));
    const renewed = await renew(post(maya.cookie));
    expect([renewed.status, renewed.headers.get('cache-control')]).toEqual([204, 'no-store']);
    const next = await urlOf(await address(post(maya.cookie)));
    expect(next).not.toBe(old);
    expect(await overlayOfToken(app, new URL(old).hash.slice(1))).toBeNull();
  });

  it('says so when its address cannot be shown any more, and "Regenerate" helps', async () => {
    const maya = await someone();
    await renewOverlayAddress(app, { creatorId: maya.creatorId, sealing, now: NOW });
    const { address, renew } = routes(ring());
    expect(await refusal(await address(post(maya.cookie)))).toEqual([409, 'address_gone']);
    expect((await renew(post(maya.cookie))).status).toBe(204);
    await urlOf(await address(post(maya.cookie)));
  });

  it('saves what the card changes, and nothing else that is sent', async () => {
    const maya = await someone();
    const { save } = routes();
    const saved = await save(post(maya.cookie, { alertAt: 'top_left', calm: true }));
    expect([saved.status, saved.headers.get('cache-control')]).toEqual([204, 'no-store']);
    expect(await overlaySettings(app, maya.creatorId)).toMatchObject({
      ...{ alertAt: 'top_left', counterAt: 'top_right', counter: null, calm: true },
    });
    for (const bad of [
      ...[{}, [], null, { counter: 'money' }, { alertAt: 'center' }, { calm: 'yes' }],
      ...[
        { calm: false, version: 9 },
        { creatorId: maya.creatorId, calm: false },
      ],
    ]) {
      expect(await refusal(await save(post(maya.cookie, bad)))).toEqual([400, 'invalid_request']);
    }
    expect(await refusal(await save(post(maya.cookie, { counterAt: 'top_left' })))).toEqual([
      409,
      'same_place',
    ]);
    expect(await overlaySettings(app, maya.creatorId)).toMatchObject({ calm: true, version: 1 });
  });

  it('shows a test alert, which counts nowhere, and not while alerts are paused', async () => {
    const maya = await someone();
    const { test: send } = routes();
    const state = () => overlayState(app, maya.creatorId, NOW);
    expect((await send(post(maya.cookie))).status).toBe(204);
    expect((await state()).events).toMatchObject([{ kind: 'sale', isTest: true }]);
    expect((await state()).counter?.value).toBe(0);
    paused = true;
    try {
      expect(await refusal(await send(post(maya.cookie)))).toEqual([409, 'alerts_paused']);
    } finally {
      paused = false;
    }
    expect((await state()).events).toHaveLength(1);
  });

  it('sends no test alert while the account is suspended, and says why', async () => {
    const maya = await someone();
    const { test: send } = routes();
    const become = (status: string) =>
      db.sql`UPDATE creators SET status = ${status} WHERE id = ${maya.creatorId}`;
    await become('suspended');
    // Whatever else stands in the way: this one is about them.
    paused = true;
    try {
      const refused = await send(post(maya.cookie));
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({
        error: {
          code: 'overlay_empty',
          message: 'Your overlay is empty while your account is suspended.',
        },
      });
    } finally {
      paused = false;
    }
    await become('paused');
    expect((await send(post(maya.cookie))).status).toBe(204);
    expect((await overlayState(app, maya.creatorId, NOW)).events).toHaveLength(1);
  });

  it('stops somebody who presses "Send test alert" without end, and nobody else', async () => {
    const [maya, tom] = [await someone(), await someone()];
    const { test: send } = routes();
    const { limit } = ROUTE_LIMITS['overlay.test'].account;
    for (let i = 0; i < limit; i += 1) {
      expect((await send(post(maya.cookie))).status).toBe(204);
    }
    expect(await refusal(await send(post(maya.cookie)))).toEqual([429, 'rate_limited']);
    expect((await send(post(tom.cookie))).status).toBe(204);
  });

  it('starts "this stream" at 0 again', async () => {
    const maya = await someone();
    const before = new Date(NOW.getTime() - 60_000);
    await db.sql`
      INSERT INTO sale_events (creator_id, game_id, kind, is_test, created_at)
      SELECT ${maya.creatorId}, id, 'sale', false, ${before} FROM games WHERE slug = 'horror'
    `;
    const { save, reset } = routes();
    await save(post(maya.cookie, { counter: 'stream' }));
    const count = async () => (await overlayState(app, maya.creatorId, NOW)).counter;
    expect(await count()).toEqual({ kind: 'stream', value: 1 });
    expect((await reset(post(maya.cookie))).status).toBe(204);
    expect(await count()).toEqual({ kind: 'stream', value: 0 });
  });

  it('AT-37 has its address in no line of the log', async () => {
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join('')).toContain('overlay.address_renewed');
    expect(lines.join('').match(OVERLAY_SECRET_PATTERN)).toBeNull();
  });
});
