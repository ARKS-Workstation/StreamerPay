import { randomBytes, randomUUID } from 'node:crypto';

import {
  GAME_OPERATION_IDS,
  GAME_OPERATIONS,
  type GameOperation,
  type GameOperationId,
  type OperationResponse,
} from '@sp/api-contract';
import { migrate } from '@sp/db';
import { Keyring } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ApiError } from '../errors';
import { buildServer, type ApiServer } from '../server';
import { gameError } from './errors';
import { gameScope, type GameCall, type LicenceHolder, type LicenceReader } from './scope';

const db = useTestDatabase();
const sealing = new Keyring(new Map([[1, randomBytes(32)]]));
let sql: postgres.Sql;

beforeAll(async () => {
  await migrate(db.url);
  // As the api connects: the application role, and its small pool.
  sql = postgres(db.url, {
    prepare: false,
    max: 5,
    connection: { options: '-c role=sp_app' },
    onnotice: () => undefined,
  });
}, DATABASE_HOOK_TIMEOUT_MS);
afterAll(() => sql.end());

const LICENCE: LicenceHolder = {
  tokenId: randomUUID(),
  entitlementId: randomUUID(),
  game: 'horror',
  kind: 'creator',
  installId: randomUUID(),
};
const OTHER: LicenceHolder = { ...LICENCE, entitlementId: randomUUID() };

/** Stands in for the token check, which has its own tests: `Bearer other` is another licence. */
const readLicence: LicenceReader = async (request) => {
  const { authorization } = request.headers;
  if (!authorization) return null;
  return authorization === 'Bearer other' ? OTHER : LICENCE;
};

type PostId = {
  [Id in GameOperationId]: (typeof GAME_OPERATIONS)[Id]['method'] extends 'POST' ? Id : never;
}[GameOperationId];
const POSTS = GAME_OPERATION_IDS.filter(
  (id): id is PostId => GAME_OPERATIONS[id].method === 'POST',
);

/** The path, query and body of an operation's example in the contract. */
function example(id: GameOperationId) {
  const operation: GameOperation = GAME_OPERATIONS[id];
  const params = (operation.example.params ?? {}) as Record<string, string>;
  const path = operation.path.replace(/\{(\w+)\}/g, (_, name: string) => params[name] ?? '');
  const query = new URLSearchParams((operation.example.query ?? {}) as Record<string, string>);
  return {
    method: operation.method,
    url: query.size > 0 ? `${path}?${query}` : path,
    body: operation.example.body as Record<string, unknown> | undefined,
  };
}

interface Send {
  key?: string;
  body?: unknown;
  raw?: string;
  url?: string;
  headers?: Record<string, string>;
}

const send = (app: ApiServer, id: GameOperationId, options: Send = {}) => {
  const { method, url, body } = example(id);
  const payload = options.raw ?? JSON.stringify(options.body ?? body);
  return app.inject({
    method,
    url: options.url ?? url,
    headers: {
      authorization: 'Bearer one',
      ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      ...(options.key ? { 'idempotency-key': options.key } : {}),
      ...options.headers,
    },
    ...(method === 'POST' ? { payload } : {}),
  });
};

let written = 0;
/** Something a handler creates: one row of its own each time it runs. */
const create = async (tx: postgres.TransactionSql, what: string): Promise<void> => {
  written += 1;
  await tx`
    INSERT INTO rate_limit_hits (bucket, window_start, count)
    VALUES (${`scope_test.${what.toLowerCase()}:ip:${String(written).padStart(64, '0')}`}, now(), 1)
  `;
};
const created = async (what: string): Promise<number> => {
  const rows = await db.sql`
    SELECT 1 FROM rate_limit_hits WHERE bucket LIKE ${`scope\\_test.${what.toLowerCase()}:%`}
  `;
  return rows.length;
};

/** An api with one operation, answered by `handle`. */
const serve = <Id extends GameOperationId>(
  id: Id,
  handle: (call: GameCall<Id>) => Promise<OperationResponse<Id> | ApiError>,
): ApiServer =>
  buildServer({
    logLevel: 'silent',
    game: { sql, sealing, readLicence, operations: (api) => api.on(id, { handle }) },
  });

describe('Idempotency-Key on every POST (plan 8.1, 4.2)', () => {
  /** Every POST of the contract, each creating a row and answering its example, marked. */
  let app: ApiServer;
  beforeAll(() => {
    app = buildServer({
      logLevel: 'silent',
      game: {
        sql,
        sealing,
        readLicence,
        operations: (api) => {
          for (const id of POSTS) {
            api.on(id, {
              handle: async (call) => {
                await create(call.db, id);
                return GAME_OPERATIONS[id].example.response as OperationResponse<typeof id>;
              },
            });
          }
        },
      },
    });
  });
  afterAll(() => app.close());

  it('covers the whole contract', () => {
    expect(POSTS).toHaveLength(10);
  });

  it.each(POSTS)(
    'AT-10 %s repeated with the same key returns the same response and creates nothing new',
    async (id) => {
      const key = randomUUID();
      const first = await send(app, id, { key });
      expect(first.statusCode, first.body).toBe(200);
      expect(await created(id)).toBe(1);

      const again = await send(app, id, { key });
      expect(again.statusCode).toBe(200);
      expect(again.rawPayload.equals(first.rawPayload)).toBe(true);
      expect(again.headers['content-type']).toBe(first.headers['content-type']);
      expect(again.headers['content-type']).toBe('application/json; charset=utf-8');
      expect(await created(id)).toBe(1);

      // The same key with another body is refused, and does nothing.
      const { body } = example(id);
      const other = await send(app, id, { key, body: { ...body, more: true } });
      expect(other.statusCode).toBe(422);
      expect(other.json()).toMatchObject({ error: { code: 'idempotency_key_reused' } });
      expect(await created(id)).toBe(1);

      // A new key, or none, is a new request.
      await send(app, id, { key: randomUUID() });
      await send(app, id);
      expect(await created(id)).toBe(3);
    },
  );

  it('compares the body byte for byte, and the path', async () => {
    const key = randomUUID();
    const session = randomUUID();
    const url = `/v1/game/sessions/${session}/end`;
    const raw = '{"client_time":"2027-03-01T19:12:20Z"}';
    expect((await send(app, 'endSession', { key, url, raw })).statusCode).toBe(200);
    expect((await send(app, 'endSession', { key, url, raw })).statusCode).toBe(200);
    const spaced = '{"client_time": "2027-03-01T19:12:20Z"}';
    expect((await send(app, 'endSession', { key, url, raw: spaced })).statusCode).toBe(422);
    const elsewhere = `/v1/game/sessions/${randomUUID()}/end`;
    expect((await send(app, 'endSession', { key, url: elsewhere, raw })).statusCode).toBe(422);
  });

  it('keeps callers apart: the same key is another request for another licence or install', async () => {
    const key = randomUUID();
    const before = await created('sendEvents');
    await send(app, 'sendEvents', { key });
    await send(app, 'sendEvents', { key, headers: { authorization: 'Bearer other' } });
    expect(await created('sendEvents')).toBe(before + 2);

    const { body } = example('createDeviceCode');
    const codes = await created('createDeviceCode');
    const install = randomUUID();
    await send(app, 'createDeviceCode', { key, body: { ...body, install_id: install } });
    await send(app, 'createDeviceCode', { key, body: { ...body, install_id: randomUUID() } });
    expect(await created('createDeviceCode')).toBe(codes + 2);
  });

  it('refuses a key that is not printable ASCII, or is too long', async () => {
    for (const key of ['two words', 'k'.repeat(256), 'clé']) {
      const response = await send(app, 'sendEvents', { key });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: { code: 'invalid_request' } });
    }
    expect((await send(app, 'sendEvents', { key: 'k'.repeat(255) })).statusCode).toBe(200);
  });
});

describe('two requests with one key at the same time', () => {
  it('AT-10 runs the work once and gives both the same answer', async () => {
    const app = serve('createDeviceCode', async ({ db: tx }) => {
      await create(tx, 'atOnce');
      await tx`SELECT pg_sleep(0.1)`;
      return {
        device_code: randomBytes(24).toString('base64url'),
        user_code: 'WDJBMJHT',
        verification_uri: 'https://streamerpay.example/activate',
        expires_in: 900,
        interval: 5,
        eula: { version: '1.2.0', url: 'https://streamerpay.example/terms/game-licence' },
      };
    });
    const key = randomUUID();
    const answers = await Promise.all(
      Array.from({ length: 5 }, () => send(app, 'createDeviceCode', { key })),
    );
    expect(answers.map((answer) => answer.statusCode)).toEqual([200, 200, 200, 200, 200]);
    expect(new Set(answers.map((answer) => answer.body)).size).toBe(1);
    expect(await created('atOnce')).toBe(1);
    await app.close();
  });

  it('asks a repeat to wait when the first takes too long, and answers it later', async () => {
    let finish = () => {};
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const app = serve('sendEvents', async () => {
      await held;
      return { results: [] };
    });
    const key = randomUUID();
    const first = send(app, 'sendEvents', { key });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const early = await send(app, 'sendEvents', { key });
    expect(early.statusCode).toBe(409);
    expect(early.json()).toMatchObject({ error: { code: 'idempotency_in_progress' } });
    expect(early.headers['retry-after']).toBe('1');
    finish();
    expect((await first).statusCode).toBe(200);
    expect((await send(app, 'sendEvents', { key })).statusCode).toBe(200);
    await app.close();
  });
});

describe('refused and failed requests', () => {
  it('keeps nothing of a request that throws, and its key can be used again', async () => {
    let refuse = true;
    const app = serve('exchangeDeviceCode', async ({ db: tx }) => {
      await create(tx, 'thrown');
      if (refuse) throw gameError('authorization_pending');
      return {
        token_type: 'Bearer',
        licence_token: 'header.payload.signature',
        expires_in: 60,
        refresh_token: 'r'.repeat(40),
      };
    });
    const key = randomUUID();
    const pending = await send(app, 'exchangeDeviceCode', { key });
    expect(pending.statusCode).toBe(400);
    expect(pending.json()).toMatchObject({ error: { code: 'authorization_pending' } });
    expect(await created('thrown')).toBe(0);

    // One key serves a whole round of polling: only the answer with the tokens is kept.
    refuse = false;
    const done = await send(app, 'exchangeDeviceCode', { key });
    const again = await send(app, 'exchangeDeviceCode', { key });
    expect(done.statusCode).toBe(200);
    expect(again.body).toBe(done.body);
    expect(await created('thrown')).toBe(1);
    await app.close();
  });

  it('keeps what a returned refusal wrote, and says how long to wait', async () => {
    const app = serve('exchangeDeviceCode', async ({ db: tx }) => {
      await create(tx, 'counted');
      return gameError('slow_down', { retryAfterSeconds: 10 });
    });
    const key = randomUUID();
    for (const count of [1, 2]) {
      const response = await send(app, 'exchangeDeviceCode', { key });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: { code: 'slow_down' } });
      expect(response.headers['retry-after']).toBe('10');
      expect(await created('counted')).toBe(count);
    }
    await app.close();
  });

  it('hides the cause of a failure and undoes it', async () => {
    const app = serve('sendEvents', async ({ db: tx }) => {
      await create(tx, 'failed');
      throw new Error('a detail nobody outside may read');
    });
    const response = await send(app, 'sendEvents', { key: randomUUID() });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toMatchObject({ error: { code: 'internal_error' } });
    expect(response.body).not.toContain('detail');
    expect(await created('failed')).toBe(0);
    await app.close();
  });
});

describe('what is kept', () => {
  it('never holds a token in clear', async () => {
    const licence = `${'a'.repeat(30)}.${'b'.repeat(60)}.${'c'.repeat(90)}`;
    const refresh = `refresh-${randomBytes(24).toString('hex')}`;
    const app = serve('exchangeDeviceCode', async () => ({
      token_type: 'Bearer',
      licence_token: licence,
      expires_in: 60,
      refresh_token: refresh,
    }));
    const key = randomUUID();
    const first = await send(app, 'exchangeDeviceCode', { key });
    expect(first.json()).toMatchObject({ licence_token: licence, refresh_token: refresh });
    const [row] = await db.sql<{ text: string; response_sealed: Buffer }[]>`
      SELECT i::text AS text, response_sealed FROM api_idempotency i WHERE key = ${key}
    `;
    expect(row?.text).toContain(key);
    for (const secret of [licence, refresh]) {
      expect(row?.text).not.toContain(secret);
      expect(row?.text).not.toContain(Buffer.from(secret).toString('hex'));
      expect(row?.response_sealed.includes(secret)).toBe(false);
    }
    // The device code in the request is not there either, only the fingerprint of the whole.
    expect(row?.text).not.toContain('example.device.code');
    await app.close();
  });
});

describe('the scope (plan 8.1)', () => {
  it('takes only strict JSON, and answers with the codes of the contract', async () => {
    let calls = 0;
    const app = serve('sendHeartbeat', async () => {
      calls += 1;
      return GAME_OPERATIONS.sendHeartbeat.example.response;
    });
    const refusal = async (options: Send) => {
      const response = await send(app, 'sendHeartbeat', options);
      expect(response.headers['cache-control']).toBe('no-store');
      const { error } = response.json<{ error: { code: string; message: string } }>();
      return { status: response.statusCode, ...error };
    };
    expect(await refusal({ raw: '{"seq":' })).toMatchObject({
      status: 400,
      code: 'invalid_request',
      message: 'The body is not valid JSON.',
    });
    expect(await refusal({ raw: '' })).toMatchObject({ status: 400, code: 'invalid_request' });
    expect(
      await refusal({ raw: '{"seq":1,"client_time":"2027-03-01T18:42:00Z","__proto__":{}}' }),
    ).toMatchObject({ status: 400, code: 'invalid_request' });
    // A number written as text is a mistake to fix in the game, not something to guess at.
    const text = await refusal({ body: { seq: '12', client_time: '2027-03-01T18:42:00Z' } });
    expect(text).toMatchObject({ status: 400, code: 'invalid_request' });
    expect(text.message).toMatch(/seq/);
    expect(await refusal({ url: '/v1/game/sessions/not-a-uuid/heartbeat' })).toMatchObject({
      status: 400,
      code: 'invalid_request',
    });
    expect(await refusal({ headers: { 'content-type': 'text/plain' } })).toMatchObject({
      status: 415,
      code: 'unsupported_media_type',
    });
    expect(await refusal({ raw: `"${'x'.repeat(1_048_576)}"` })).toMatchObject({
      status: 413,
      code: 'payload_too_large',
    });
    expect(calls).toBe(0);
    expect((await send(app, 'sendHeartbeat')).statusCode).toBe(200);
    expect(calls).toBe(1);
    await app.close();
  });

  it('sends only what the contract lists', async () => {
    const extra = { ...GAME_OPERATIONS.getManifest.example.response, internal: 'not for games' };
    const app = serve('getManifest', async () => extra);
    const response = await send(app, 'getManifest');
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual(GAME_OPERATIONS.getManifest.example.response);
    expect(response.headers['cache-control']).toBe('no-store');
    await app.close();

    const post = serve('sendHeartbeat', async () => ({
      ...GAME_OPERATIONS.sendHeartbeat.example.response,
      internal: 'not for games',
    }));
    expect((await send(post, 'sendHeartbeat', { key: randomUUID() })).body).not.toContain(
      'internal',
    );
    await post.close();
  });

  it('checks the licence before it reads the body, and hands it to the handler', async () => {
    const seen: unknown[] = [];
    const app = serve('sendEvents', async ({ licence, body }) => {
      seen.push(licence.entitlementId, body.events.length);
      return { results: [] };
    });
    const { url } = example('sendEvents');
    const without = await app.inject({
      method: 'POST',
      url,
      headers: { 'content-type': 'application/json' },
      payload: 'not even JSON',
    });
    expect(without.statusCode).toBe(401);
    expect(without.json()).toMatchObject({ error: { code: 'licence_required' } });
    await send(app, 'sendEvents');
    expect(seen).toEqual([LICENCE.entitlementId, 1]);
    await app.close();
  });

  it('asks of each operation the licence that the contract says (plan 8.2 Auth)', async () => {
    let holder: LicenceHolder | null = null;
    const codes: Partial<Record<GameOperationId, (string | undefined)[]>> = {};
    for (const id of GAME_OPERATION_IDS) {
      const app = buildServer({
        logLevel: 'silent',
        game: {
          sql,
          sealing,
          readLicence: async () => holder,
          operations: (api) =>
            api.on(id, { handle: async () => gameError('release_not_found') as never }),
        },
      });
      const { method, url, body } = example(id);
      codes[id] = [];
      // None at all; one of the wrong kind; one for another game; the right one.
      for (holder of [
        null,
        { ...LICENCE, kind: 'playtest' as const },
        { ...LICENCE, game: 'cozy' },
        LICENCE,
      ]) {
        const answer = await app.inject({ method, url, ...(body ? { payload: body } : {}) });
        const { error } = answer.json<{ error?: { code: string } }>();
        codes[id].push(error?.code === 'release_not_found' ? 'reached' : error?.code);
      }
      await app.close();
    }
    const anyone = ['reached', 'reached', 'reached', 'reached'];
    const owner = ['licence_required', 'reached', 'reached', 'reached'];
    const ownerOfThatGame = ['licence_required', 'reached', 'wrong_game', 'reached'];
    const creator = ['licence_required', 'wrong_licence_kind', 'reached', 'reached'];
    expect(codes).toEqual({
      createDeviceCode: anyone,
      exchangeDeviceCode: anyone,
      refreshLicence: anyone,
      getManifest: ownerOfThatGame,
      createDownload: ownerOfThatGame,
      startSession: owner,
      sendHeartbeat: owner,
      endSession: owner,
      uploadOfflineSessions: owner,
      sendEvents: creator,
      // Works without a licence, and never with that of another game.
      reportCrash: ['reached', 'reached', 'wrong_game', 'reached'],
      getCreatorBadge: creator,
      getCreatorBadgeEvents: creator,
    });
  });

  it('runs the limits first, for a repeat too', async () => {
    let limited = false;
    const app = buildServer({
      logLevel: 'silent',
      game: {
        sql,
        sealing,
        readLicence,
        operations: (api) =>
          api.on('sendEvents', {
            before: [
              async () => {
                if (limited) throw gameError('rate_limited', { retryAfterSeconds: 7 });
              },
            ],
            handle: async () => ({ results: [] }),
          }),
      },
    });
    const key = randomUUID();
    expect((await send(app, 'sendEvents', { key })).statusCode).toBe(200);
    limited = true;
    const refused = await send(app, 'sendEvents', { key });
    expect(refused.statusCode).toBe(429);
    expect(refused.headers['retry-after']).toBe('7');
    await app.close();
  });

  it('needs no browser origin, and can never read the session cookie', async () => {
    const app = serve('sendEvents', async ({ request }) => {
      await request.session();
      return { results: [] };
    });
    const response = await send(app, 'sendEvents', {
      headers: { 'sec-fetch-site': 'cross-site', cookie: '__Host-sp_session=anything' },
    });
    // Not the CSRF refusal (403): the route is reached, and its handler fails on the cookie.
    expect(response.statusCode).toBe(500);
    await app.close();
  });

  it('does not start with an operation whose licence nobody checks', async () => {
    const app = buildServer({ logLevel: 'silent' });
    app.register(
      gameScope({
        sql,
        sealing,
        operations: (api) => api.on('sendEvents', { handle: async () => ({ results: [] }) }),
      }),
      { prefix: '/v1/game' },
    );
    await expect(app.ready()).rejects.toThrow(/sendEvents takes a licence token/);
  });
});
