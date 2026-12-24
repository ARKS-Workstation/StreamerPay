import {
  createHmac,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  verify,
  type KeyObject,
} from 'node:crypto';

import {
  LicenceClaims,
  LicenceHeader,
  TokenResponse,
  type DeviceCodeResponse,
  type GameErrorCode,
} from '@sp/api-contract';
import {
  approveActivation,
  createRateLimiter,
  findActivation,
  migrate,
  removeDevice,
  type ApprovalResult,
} from '@sp/db';
import {
  Keyring,
  publicSigningKey,
  rateLimitHash,
  SigningKey,
  signingKeyId,
  TrustedKeys,
} from '@sp/domain';
import type { LicenceKeys } from '@sp/domain/game';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { Value } from 'typebox/value';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { buildServer, type ApiServer } from '../server';
import { gameApi } from './index';

const db = useTestDatabase();
const keyring = new Keyring(new Map([[1, randomBytes(32)]]));

const signingKey = (privateKey: KeyObject) =>
  new SigningKey(signingKeyId('licence', privateKey), privateKey);
const pair = generateKeyPairSync('rsa', { modulusLength: 3072 });
const key = signingKey(pair.privateKey);
const stranger = signingKey(generateKeyPairSync('rsa', { modulusLength: 3072 }).privateKey);
const keys: LicenceKeys = {
  key,
  trusted: new TrustedKeys([key]),
  issuer: 'streamerpay-test',
};

/** The api's clock, which tests move. */
let ahead = 0;
beforeEach(() => {
  ahead = 0;
});
const clock = () => new Date(Date.now() + ahead);
const DAY = 86_400_000;

const EULA = { version: '1.2.0', url: 'https://streamerpay.example/terms/game-licence' };

const lines: string[] = [];

/** One api process, as main.ts builds it, with two operations that take a licence beside it. */
function apiProcess(eula = EULA) {
  const sql = postgres(db.url, {
    prepare: false,
    max: 5,
    connection: { options: '-c role=sp_app' },
    onnotice: () => undefined,
  });
  const limiter = createRateLimiter(sql, (scope, value) => rateLimitHash(keyring, scope, value));
  const game = gameApi({
    sql,
    sealing: keyring,
    publicOrigin: 'https://streamerpay.example',
    eula,
    builds: null,
    keys,
    clock,
  });
  const app = buildServer({
    logStream: { write: (line) => void lines.push(line) },
    trustedProxyHeader: 'do-connecting-ip',
    rateLimiter: limiter,
    game: {
      ...game,
      operations: (api) => {
        game.operations(api);
        api.on('sendEvents', {
          handle: async ({ licence, body }) => {
            holders.push(licence);
            return {
              results: body.events.map(({ event_id }) => ({ event_id, status: 'accepted' })),
            };
          },
        });
        api.on('getCreatorBadgeEvents', {
          handle: async () => ({ cursor: 'c1', interval: 30, events: [] }),
        });
      },
    },
  });
  return { app, sql, limiter };
}
/** The licences the handler of `sendEvents` was given. */
const holders: unknown[] = [];

let one: ReturnType<typeof apiProcess>;
let two: ReturnType<typeof apiProcess>;
beforeAll(async () => {
  await migrate(db.url);
  [one, two] = [apiProcess(), apiProcess()];
}, DATABASE_HOOK_TIMEOUT_MS);
afterAll(async () => {
  for (const { app, sql } of [one, two]) {
    await app.close();
    await sql.end();
  }
});

let addresses = 0;
interface Options {
  key?: string;
  app?: ApiServer;
}
const post = (path: string, payload: object, { key, app = one.app }: Options = {}) => {
  addresses += 1;
  return app.inject({
    method: 'POST',
    url: `/v1/game${path}`,
    payload,
    headers: {
      'do-connecting-ip': `198.51.${100 + Math.floor(addresses / 250)}.${addresses % 250}`,
      ...(key ? { 'idempotency-key': key } : {}),
    },
  });
};
const code = (answer: { json: () => unknown }) =>
  (answer.json() as { error?: { code: GameErrorCode } }).error?.code;

interface Player {
  userId: string;
  entitlementId: string;
}
async function player(): Promise<Player> {
  const email = `${randomUUID()}@player.test`;
  const [user] = await db.sql<{ id: string }[]>`
    INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
  `;
  const [licence] = await db.sql<{ id: string }[]>`
    INSERT INTO entitlements (user_id, game_id, kind)
    SELECT ${user?.id ?? ''}, id, 'review' FROM games WHERE slug = 'horror'
    RETURNING id
  `;
  return { userId: user?.id ?? '', entitlementId: licence?.id ?? '' };
}
const setStatus = ({ entitlementId }: Player, status: string) => db.sql`
  UPDATE entitlements SET status = ${status}, revoked_at = ${status === 'revoked' ? new Date() : null}
  WHERE id = ${entitlementId}
`;

/** The game asks for a code. */
async function start(install_id: string = randomUUID()) {
  const answer = await post('/device-codes', {
    game: 'horror',
    platform: 'windows',
    device_name: 'Living room PC',
    install_id,
  });
  const { device_code, user_code } = answer.json<DeviceCodeResponse>();
  return { device_code, user_code, install_id };
}
type Started = Awaited<ReturnType<typeof start>>;
/** The player types it on `/activate` and approves. */
async function approve({ user_code }: Started, { userId }: Player): Promise<ApprovalResult> {
  addresses += 1;
  const ip = `203.0.${Math.floor(addresses / 250)}.${addresses % 250}`;
  const found = await findActivation(two.sql, two.limiter, { typed: user_code, userId, ip });
  if (found.status !== 'found') throw new Error(found.status);
  return approveActivation(two.sql, { activationId: found.activation.id, userId });
}
/** The game polls. */
const poll = ({ device_code, install_id }: Started, options?: Options) =>
  post('/token', { device_code, install_id, eula_version: EULA.version }, options);

interface Tokens extends TokenResponse {
  install_id: string;
}
async function activate(who: Player, installId?: string): Promise<Tokens> {
  const started = await start(installId);
  expect(await approve(started, who)).toEqual({ status: 'approved' });
  const answer = await poll(started);
  expect(answer.statusCode).toBe(200);
  return { ...answer.json<TokenResponse>(), install_id: started.install_id };
}
const refresh = (
  { refresh_token, install_id }: { refresh_token: string; install_id: string },
  { eula_version, ...options }: Options & { eula_version?: string } = {},
) =>
  post(
    '/token/refresh',
    { refresh_token, install_id, ...(eula_version ? { eula_version } : {}) },
    options,
  );

/** What this player accepted, in the order they did. */
const accepted = async ({ userId }: Player) => {
  const rows = await db.sql<{ version: string; install_id: string; accepted_at: Date }[]>`
    SELECT user_id, document, version, entitlement_id, install_id, accepted_at
    FROM terms_acceptances WHERE user_id = ${userId} ORDER BY accepted_at, id
  `;
  return [...rows];
};

/** A request that needs a licence, with whatever this says it has. */
const events = (authorization?: string, app = one.app) =>
  app.inject({
    method: 'POST',
    url: '/v1/game/events',
    payload: {
      events: [
        {
          event_id: randomUUID(),
          type: 'chapter',
          chapter_id: 'ch1',
          occurred_at: '2026-12-01T10:00:00Z',
        },
      ],
    },
    headers: authorization === undefined ? {} : { authorization },
  });

const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const read = (jwt: string, at: 0 | 1): Record<string, unknown> =>
  JSON.parse(Buffer.from(jwt.split('.')[at] ?? '', 'base64url').toString()) as never;

describe('the first licence token (plan 8.3)', () => {
  it('comes with the approval: RS256, for this install and 30 days, with a refresh token', async () => {
    const [who, before] = [await player(), Math.floor(Date.now() / 1000)];
    const tokens = await activate(who);
    const { install_id, ...response } = tokens;
    expect(Value.Check(TokenResponse, response)).toBe(true);
    expect(response).toMatchObject({ token_type: 'Bearer', expires_in: 30 * 86_400 });

    const jwt = tokens.licence_token;
    const [header, claims] = [read(jwt, 0), read(jwt, 1)];
    expect(Value.Check(LicenceHeader, header)).toBe(true);
    expect(header).toEqual({ alg: 'RS256', typ: 'licence+jwt', kid: key.kid });
    expect(Value.Check(LicenceClaims, claims)).toBe(true);
    expect(claims).toMatchObject({
      iss: 'streamerpay-test',
      aud: 'streamerpay-game',
      entitlement_id: who.entitlementId,
      game: 'horror',
      kind: 'review',
      install_id,
    });
    expect(claims.iat).toBeGreaterThanOrEqual(before);
    expect(Number(claims.exp) - Number(claims.iat)).toBe(30 * 86_400);
    // As a game checks it: the public key, over the text as it came.
    const signed = Buffer.from(jwt.slice(0, jwt.lastIndexOf('.')));
    const signature = Buffer.from(jwt.split('.')[2] ?? '', 'base64url');
    expect(verify('sha256', signed, pair.publicKey, signature)).toBe(true);

    const [row] = await db.sql`SELECT * FROM licence_tokens WHERE jti = ${String(claims.jti)}`;
    expect(row).toMatchObject({
      kid: key.kid,
      entitlement_id: who.entitlementId,
      install_id,
      issued_at: new Date(Number(claims.iat) * 1000),
      expires_at: new Date(Number(claims.exp) * 1000),
      revoked_at: null,
    });
  });

  it('is given once, whichever of two polls comes first', async () => {
    const [who, started] = [await player(), await start()];
    await approve(started, who);
    const answers = await Promise.all([poll(started), poll(started, { app: two.app })]);
    expect(answers.map((answer) => answer.statusCode).sort()).toEqual([200, 400]);
    expect(answers.map(code)).toContain('invalid_grant');
  });

  it('waits while the licence is on hold, and is refused once it has ended', async () => {
    const [who, started] = [await player(), await start()];
    await approve(started, who);
    const said = async () => {
      const answer = await poll(started, { key: 'poll-1' });
      return [answer.statusCode, code(answer)];
    };
    await setStatus(who, 'suspended');
    expect(await said()).toEqual([403, 'licence_suspended']);
    await setStatus(who, 'revoked');
    expect(await said()).toEqual([403, 'licence_ended']);
    // The refund failed: the approval still stands, and so does the code.
    await setStatus(who, 'active');
    expect(await said()).toEqual([200, undefined]);
  });

  it('AT-10 comes again for the same Idempotency-Key, and only then', async () => {
    const [who, started] = [await player(), await start()];
    const early = await poll(started, { key: 'poll-1' });
    expect(code(early)).toBe('authorization_pending');
    await approve(started, who);
    const first = await poll(started, { key: 'poll-1' });
    const again = await poll(started, { key: 'poll-1', app: two.app });
    expect(first.statusCode).toBe(200);
    expect(again.body).toBe(first.body);
    expect(code(await poll(started, { key: 'poll-2' }))).toBe('invalid_grant');
    expect(code(await poll(started))).toBe('invalid_grant');
    const given = await db.sql`
      SELECT 1 FROM licence_tokens WHERE install_id = ${started.install_id}
    `;
    expect(given).toHaveLength(1);
  });

  it('keeps which licence agreement was accepted for it, on each device (plan 8.1)', async () => {
    const who = await player();
    const first = await activate(who);
    const second = await activate(who);
    const [{ accepted_at: at } = {}] = await accepted(who);
    const of = (install_id: string) => ({
      user_id: who.userId,
      document: 'eula',
      version: '1.2.0',
      entitlement_id: who.entitlementId,
      install_id,
      accepted_at: expect.any(Date) as Date,
    });
    expect(await accepted(who)).toEqual([of(first.install_id), of(second.install_id)]);
    expect(Math.abs(Number(at) - Date.now())).toBeLessThan(60_000);
    // Installed again under the same ID, a day later: the first time stays.
    ahead += DAY;
    await activate(who, first.install_id);
    expect(await accepted(who)).toEqual([
      { ...of(first.install_id), accepted_at: at },
      of(second.install_id),
    ]);
    // A poll that gives no licence keeps nothing.
    const [held, started] = [await player(), await start()];
    await approve(started, held);
    await setStatus(held, 'suspended');
    expect(code(await poll(started))).toBe('licence_suspended');
    expect(await accepted(held)).toEqual([]);
  });

  it('is refused to a fourth device, until one of the three is removed (P11)', async () => {
    const who = await player();
    const three = [await activate(who), await activate(who), await activate(who)];
    const fourth = await start();
    const refused = await approve(fourth, who);
    if (refused.status !== 'device_limit') throw new Error(refused.status);
    expect(code(await poll(fourth))).toBe('authorization_pending');
    const given = await db.sql`
      SELECT 1 FROM licence_tokens WHERE install_id = ${fourth.install_id}
    `;
    expect(given).toHaveLength(0);

    const [first] = three as [Tokens, ...Tokens[]];
    const [device] = await db.sql<{ id: string }[]>`
      SELECT id FROM devices WHERE install_id = ${first.install_id}
    `;
    await removeDevice(two.sql, { deviceId: device?.id ?? '', userId: who.userId });
    expect(await approve(fourth, who)).toEqual({ status: 'approved' });
    expect((await poll(fourth)).statusCode).toBe(200);
    // The one that was removed is told so, and cannot go on.
    const removed = await events(`Bearer ${first.licence_token}`);
    expect([removed.statusCode, code(removed)]).toEqual([401, 'licence_revoked']);
    const over = await refresh(first);
    expect([over.statusCode, code(over)]).toEqual([400, 'invalid_grant']);
  });
});

describe('POST /v1/game/token/refresh (plan 8.3)', () => {
  it('gives the next licence token and the next refresh token', async () => {
    const first = await activate(await player());
    ahead += 2 * DAY;
    const answer = await refresh(first);
    expect(answer.statusCode).toBe(200);
    expect(answer.headers['cache-control']).toBe('no-store');
    const next = answer.json<TokenResponse>();
    expect(Value.Check(TokenResponse, next)).toBe(true);
    expect(next.refresh_token).not.toBe(first.refresh_token);
    const [old, claims] = [read(first.licence_token, 1), read(next.licence_token, 1)];
    expect(claims.jti).not.toBe(old.jti);
    expect(Number(claims.exp) - Number(old.exp)).toBeGreaterThanOrEqual(2 * 86_400);
    for (const { licence_token } of [first, next]) {
      expect((await events(`Bearer ${licence_token}`)).statusCode).toBe(200);
    }
  });

  it('AT-10 gives the same tokens again for the same Idempotency-Key, and makes no more', async () => {
    const first = await activate(await player());
    const [a, b] = await Promise.all([
      refresh(first, { key: 'refresh-1' }),
      refresh(first, { key: 'refresh-1', app: two.app }),
    ]);
    const c = await refresh(first, { key: 'refresh-1' });
    expect(a?.statusCode).toBe(200);
    expect(b?.body).toBe(a?.body);
    expect(c.body).toBe(a?.body);
    const count = await db.sql`
      SELECT 1 FROM licence_tokens WHERE install_id = ${first.install_id}
    `;
    expect(count).toHaveLength(2);
    // Neither the answer that is kept nor any row says what the tokens are.
    const next = a?.json<TokenResponse>();
    const [kept] = await db.sql<{ everything: string }[]>`
      SELECT (SELECT string_agg(i::text, '') FROM api_idempotency i)
             || (SELECT string_agg(r::text, '') FROM refresh_tokens r)
             || (SELECT string_agg(l::text, '') FROM licence_tokens l)
             || (SELECT string_agg(c::text, '') FROM device_codes c) AS everything
    `;
    expect(kept?.everything).toContain('refresh-1');
    for (const secret of [next?.licence_token.split('.')[2], next?.refresh_token.slice(26)]) {
      expect(secret?.length).toBeGreaterThan(30);
      expect(kept?.everything).not.toContain(secret);
      expect(kept?.everything).not.toContain(Buffer.from(secret ?? '').toString('hex'));
    }
  });

  it('goes on whatever became of the licence agreement, and keeps a new one accepted', async () => {
    const who = await player();
    let tokens = await activate(who);
    const newer = apiProcess({ ...EULA, version: '2.0.0' });
    const next = async (eula_version?: string) => {
      const answer = await refresh(tokens, {
        app: newer.app,
        ...(eula_version ? { eula_version } : {}),
      });
      expect(answer.statusCode).toBe(200);
      tokens = { ...tokens, ...answer.json<TokenResponse>() };
      return (await accepted(who)).map(({ version, install_id }) => [version, install_id]);
    };
    // Someone who says no to the new one plays on under the one they accepted.
    const before = [['1.2.0', tokens.install_id]];
    expect(await next()).toEqual(before);
    expect(await next('1.2.0')).toEqual(before);
    // No version that the game made up.
    expect(await next('3.0.0')).toEqual(before);
    const after = [...before, ['2.0.0', tokens.install_id]];
    expect(await next('2.0.0')).toEqual(after);
    expect(await next('2.0.0')).toEqual(after);
    // A refresh that gives nothing keeps nothing either.
    const other = await activate(await player());
    const wrong = await refresh(
      { ...other, install_id: randomUUID() },
      { app: newer.app, eula_version: '2.0.0' },
    );
    expect(code(wrong)).toBe('invalid_grant');
    const [kept] = await db.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM terms_acceptances
      WHERE install_id = ${other.install_id} AND version = '2.0.0'
    `;
    expect(kept?.n).toBe(0);
    await newer.app.close();
    await newer.sql.end();
  });

  it('gives a revoked licence no new token, and one on hold none for now', async () => {
    const who = await player();
    const first = await activate(who);
    const bearer = `Bearer ${first.licence_token}`;
    const said = async () => {
      const [refreshed, used] = [await refresh(first), await events(bearer)];
      return [refreshed.statusCode, code(refreshed), used.statusCode, code(used)];
    };
    await setStatus(who, 'suspended');
    expect(await said()).toEqual([403, 'licence_suspended', 403, 'licence_suspended']);
    await setStatus(who, 'revoked');
    expect(await said()).toEqual([403, 'licence_ended', 403, 'licence_ended']);
    await setStatus(who, 'active');
    expect(await said()).toEqual([200, undefined, 200, undefined]);
  });

  it('ends every token of the device when a stolen one is used after it was replaced', async () => {
    const first = await activate(await player());
    const second = { ...first, ...(await refresh(first)).json<TokenResponse>() };
    const third = { ...first, ...(await refresh(second)).json<TokenResponse>() };
    lines.length = 0;
    // The refusal is an error, and what it ended stays ended all the same.
    const stolen = await refresh(first, { app: two.app, key: 'thief' });
    expect([stolen.statusCode, code(stolen)]).toEqual([400, 'invalid_grant']);
    const { licence_token, refresh_token } = third;
    const used = await events(`Bearer ${licence_token}`);
    expect([used.statusCode, code(used)]).toEqual([401, 'licence_revoked']);
    expect(code(await refresh(third))).toBe('invalid_grant');
    // Whoever watches the logs sees which device it was, and no token.
    const [warning] = lines.filter((line) => line.includes('a replaced refresh token was used'));
    const [device] = await db.sql<{ id: string }[]>`
      SELECT id FROM devices WHERE install_id = ${first.install_id}
    `;
    expect(JSON.parse(warning ?? '{}')).toMatchObject({ level: 40, deviceId: device?.id });
    expect(lines.join('')).not.toContain(refresh_token.slice(4));
  });

  it('refuses a token that is not one, or not of this install', async () => {
    const [first, other] = [await activate(await player()), await activate(await player())];
    for (const wrong of [
      { ...first, refresh_token: `spr_${'A'.repeat(64)}` },
      { ...first, refresh_token: first.licence_token.slice(0, 200) },
      { ...first, install_id: other.install_id },
    ]) {
      const refused = await refresh(wrong);
      expect([refused.statusCode, code(refused)]).toEqual([400, 'invalid_grant']);
    }
    expect(code(await refresh({ ...first, install_id: 'mine' }))).toBe('invalid_request');
    expect((await refresh(first)).statusCode).toBe(200);
  });

  it('is limited for one install (plan 3.10)', async () => {
    const first = await activate(await player());
    const now = Date.now() / 1000;
    // This window's count, and the next one's in case it starts during the test.
    await db.sql`
      INSERT INTO rate_limit_hits (bucket, window_start, count)
      SELECT ${`token.refresh:account:${rateLimitHash(keyring, 'account', first.install_id)}`},
             to_timestamp((floor(${now}::float8 / 3600) + step) * 3600), 20
      FROM unnest(ARRAY[0, 1]) AS step
    `;
    const refused = await refresh({ ...first, install_id: first.install_id.toUpperCase() });
    expect([refused.statusCode, code(refused)]).toEqual([429, 'rate_limited']);
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
  });
});

describe('the licence token on every other operation (plan 8.2 Auth)', () => {
  let who: Player;
  let tokens: Tokens;
  beforeAll(async () => {
    who = await player();
    tokens = await activate(who);
  });

  it('says whose licence it is, by the database and not by the token', async () => {
    holders.length = 0;
    expect((await events(`Bearer ${tokens.licence_token}`)).statusCode).toBe(200);
    // On another process, and in the spelling another library may use.
    expect((await events(`bearer  ${tokens.licence_token}`, two.app)).statusCode).toBe(200);
    const holder = {
      tokenId: read(tokens.licence_token, 1).jti,
      entitlementId: who.entitlementId,
      game: 'horror',
      kind: 'review',
      installId: tokens.install_id,
    };
    expect(holders).toEqual([holder, holder]);
  });

  it('must be there, and be of the right kind', async () => {
    const none = await events();
    expect([none.statusCode, code(none)]).toEqual([401, 'licence_required']);
    const badge = await one.app.inject({
      method: 'GET',
      url: '/v1/game/creator-badge/events',
      headers: { authorization: `Bearer ${tokens.licence_token}` },
    });
    expect([badge.statusCode, code(badge)]).toEqual([403, 'wrong_licence_kind']);
  });

  it('is refused under any algorithm but RS256, and from anyone but us', async () => {
    const claims = read(tokens.licence_token, 1);
    const header = { alg: 'RS256', typ: 'licence+jwt', kid: key.kid };
    const [, payload = '', signature = ''] = tokens.licence_token.split('.');
    const signedBy = (signer: SigningKey, head: object, body: object) => {
      const text = `${part(head)}.${part(body)}`;
      return `${text}.${signer.sign(Buffer.from(text)).toString('base64url')}`;
    };
    const hmac = (secret: Buffer | string) => {
      const text = `${part({ ...header, alg: 'HS256' })}.${payload}`;
      return `${text}.${createHmac('sha256', secret).update(text).digest('base64url')}`;
    };
    const { n } = publicSigningKey(key.kid, 'current', key.publicKey);
    const forged: Record<string, string> = {
      'alg none, with no signature': `${part({ ...header, alg: 'none' })}.${payload}.`,
      'alg none, with the signature left on': `${part({ ...header, alg: 'none' })}.${payload}.${signature}`,
      'HS256 with the public key as PEM': hmac(
        pair.publicKey.export({ type: 'spki', format: 'pem' }) as string,
      ),
      'HS256 with the public key as DER': hmac(
        pair.publicKey.export({ type: 'spki', format: 'der' }),
      ),
      'HS256 with the modulus': hmac(Buffer.from(n, 'base64url')),
      'another key, in its own name': signedBy(stranger, { ...header, kid: stranger.kid }, claims),
      'another key, in our name': signedBy(stranger, header, claims),
      'another kind of token': signedBy(key, { ...header, typ: 'JWT' }, claims),
      'another environment': signedBy(key, header, { ...claims, iss: 'streamerpay-staging' }),
      'another audience': signedBy(key, header, { ...claims, aud: 'streamerpay-console' }),
      'a token that was never given': signedBy(key, header, { ...claims, jti: randomUUID() }),
      'claims that were changed': `${part(header)}.${part({ ...claims, kind: 'creator' })}.${signature}`,
      'a refresh token': tokens.refresh_token,
      'two tokens': `${tokens.licence_token} ${tokens.licence_token}`,
      'not a token': 'x',
    };
    for (const [name, token] of Object.entries(forged)) {
      const refused = await events(`Bearer ${token}`);
      expect({ name, status: refused.statusCode, code: code(refused) }).toEqual({
        name,
        status: 401,
        code: 'licence_invalid',
      });
    }
    for (const authorization of [
      '',
      'Bearer',
      `Basic ${tokens.licence_token}`,
      tokens.licence_token,
    ]) {
      expect(code(await events(authorization))).toBe('licence_invalid');
    }
  });

  it('ends when it expires, also on the server', async () => {
    ahead += 30 * DAY - 60_000;
    expect((await events(`Bearer ${tokens.licence_token}`)).statusCode).toBe(200);
    ahead += 120_000;
    const refused = await events(`Bearer ${tokens.licence_token}`);
    expect([refused.statusCode, code(refused)]).toEqual([401, 'licence_expired']);
    // Offline for longer than that, a game still gets its next token.
    expect((await refresh(tokens)).statusCode).toBe(200);
  });
});

it('writes no token to a log line, whatever went wrong with it', () => {
  const log = lines.join('');
  expect(log).toContain('"url":"/v1/game/token/refresh"');
  expect(log).toContain('"url":"/v1/game/events"');
  expect(log).not.toMatch(/sp[dr]_|eyJ/);
});
