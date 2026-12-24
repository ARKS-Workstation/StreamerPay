import { randomBytes, randomUUID } from 'node:crypto';

import { DeviceCodeResponse, GAME_ERRORS, type TokenResponse } from '@sp/api-contract';
import {
  approveActivation,
  createRateLimiter,
  denyActivation,
  findActivation,
  migrate,
  type ApprovedActivation,
} from '@sp/db';
import { Keyring, rateLimitHash } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { Value } from 'typebox/value';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { ApiError } from '../errors';
import { buildServer, type ApiServer } from '../server';
import { activationOperations } from './activation';
import { gameError } from './errors';

const db = useTestDatabase();
const keyring = new Keyring(new Map([[1, randomBytes(32)]]));

const EULA = { version: '1.2.0', url: 'https://streamerpay.example/terms/game-licence' };

/** What stands in for the tokens of M3a.9 here, and what they were asked for. */
let issue: (activation: ApprovedActivation) => Promise<TokenResponse | ApiError>;
let issued = 0;
const TOKENS: TokenResponse = {
  token_type: 'Bearer',
  licence_token: 'header.payload.signature',
  expires_in: 60,
  refresh_token: 'example.refresh.refresh',
};
beforeEach(() => {
  issued = 0;
  issue = async () => {
    issued += 1;
    return { ...TOKENS, expires_in: issued };
  };
});

/** The api's clock, which tests move. */
let ahead = 0;
beforeEach(() => {
  ahead = 0;
});
const clock = () => new Date(Date.now() + ahead);

const lines: string[] = [];

/** One api process: its own server and its own connections, as the application role. */
function apiProcess() {
  const sql = postgres(db.url, {
    prepare: false,
    max: 5,
    connection: { options: '-c role=sp_app' },
    onnotice: () => undefined,
  });
  const limiter = createRateLimiter(sql, (scope, value) => rateLimitHash(keyring, scope, value));
  const app = buildServer({
    logStream: { write: (line) => void lines.push(line) },
    trustedProxyHeader: 'do-connecting-ip',
    rateLimiter: limiter,
    game: {
      sql,
      sealing: keyring,
      operations: activationOperations({
        publicOrigin: 'https://streamerpay.example',
        eula: EULA,
        issueTokens: (_tx, activation) => issue(activation),
        clock,
      }),
    },
  });
  return { app, sql, limiter };
}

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
  ip?: string;
  app?: ApiServer;
}
const post = (path: string, payload: object, { key, ip, app = one.app }: Options = {}) => {
  addresses += 1;
  return app.inject({
    method: 'POST',
    url: `/v1/game${path}`,
    payload,
    headers: {
      // An address of its own unless a test says so: the limits per address have their own tests.
      'do-connecting-ip': ip ?? `198.51.${100 + Math.floor(addresses / 250)}.${addresses % 250}`,
      ...(key ? { 'idempotency-key': key } : {}),
    },
  });
};
const REQUEST = { game: 'horror', platform: 'windows', device_name: 'Living room PC' };
const start = async (body: object = {}, options?: Options) => {
  const install_id = randomUUID();
  const answer = await post('/device-codes', { ...REQUEST, install_id, ...body }, options);
  return { answer, install_id, codes: answer.json<DeviceCodeResponse>() };
};
/** One poll, in which the player has accepted `eula_version`. */
const poll = (
  { codes, install_id }: { codes: DeviceCodeResponse; install_id: string },
  { eula_version = EULA.version, ...options }: Options & { eula_version?: string | null } = {},
) => {
  const body = { device_code: codes.device_code, install_id };
  return post('/token', eula_version === null ? body : { ...body, eula_version }, options);
};

/** Someone with a copy of the horror game. */
async function player(): Promise<string> {
  const email = `${randomUUID()}@player.test`;
  const [user] = await db.sql<{ id: string }[]>`
    INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
  `;
  await db.sql`
    INSERT INTO entitlements (user_id, game_id, kind)
    SELECT ${user?.id ?? ''}, id, 'review' FROM games WHERE slug = 'horror'
  `;
  return user?.id ?? '';
}
/** What `/activate` does: finds the code that was typed, then approves or denies it. */
async function decide(userCode: string, decision: 'approve' | 'deny', userId?: string) {
  const who = userId ?? (await player());
  const found = await findActivation(two.sql, two.limiter, {
    typed: `${userCode.slice(0, 4)}-${userCode.slice(4)}`,
    userId: who,
    ip: null,
  });
  if (found.status !== 'found') throw new Error(found.status);
  const input = { activationId: found.activation.id, userId: who };
  return decision === 'approve'
    ? approveActivation(two.sql, input)
    : denyActivation(two.sql, input);
}
/** Uses a limit up: this window's, and the next one's in case it starts during the test. */
const used = (
  route: string,
  scope: 'ip' | 'account',
  value: string,
  count: number,
  windowSeconds: number,
) => db.sql`
  INSERT INTO rate_limit_hits (bucket, window_start, count)
  SELECT ${`${route}:${scope}:${rateLimitHash(keyring, scope, value)}`},
         to_timestamp((floor(${Date.now() / 1000}::float8 / ${windowSeconds}) + step) * ${windowSeconds}),
         ${count}
  FROM unnest(ARRAY[0, 1]) AS step
`;
const code = (answer: { json: () => unknown }) =>
  (answer.json() as { error?: { code: string } }).error?.code;

describe('POST /v1/game/device-codes (plan 8.2)', () => {
  it('gives the codes, the address, the interval and the expiry', async () => {
    const { answer, codes, install_id } = await start();
    expect(answer.statusCode).toBe(200);
    expect(answer.headers['cache-control']).toBe('no-store');
    expect(Value.Check(DeviceCodeResponse, codes)).toBe(true);
    expect(codes).toMatchObject({
      verification_uri: 'https://streamerpay.example/activate',
      expires_in: 900,
      interval: 5,
      eula: EULA,
    });
    const rows = await db.sql`
      SELECT user_code, status, platform FROM device_codes WHERE install_id = ${install_id}
    `;
    expect([...rows]).toEqual([
      { user_code: codes.user_code, status: 'pending', platform: 'windows' },
    ]);
  });

  it('refuses a game that does not exist, and a request that is not whole', async () => {
    const unknown = await start({ game: 'no-such-game' });
    expect(unknown.answer.statusCode).toBe(404);
    expect(code(unknown.answer)).toBe('game_not_found');
    for (const body of [{ install_id: 'mine' }, { platform: 'linux' }, { device_name: '' }]) {
      const { answer } = await start(body);
      expect([answer.statusCode, code(answer)]).toEqual([400, 'invalid_request']);
    }
  });

  it('AT-10 gives the same codes when repeated with its Idempotency-Key, and makes one', async () => {
    const install_id = randomUUID();
    const send = () => start({ install_id }, { key: 'start-1' });
    const [first, second] = [await send(), await send()];
    expect(second.answer.body).toBe(first.answer.body);
    const count = () => db.sql`SELECT 1 FROM device_codes WHERE install_id = ${install_id}`;
    expect(await count()).toHaveLength(1);
    // The same moment, on two processes.
    const both = await Promise.all([
      start({ install_id }, { key: 'start-2' }),
      start({ install_id }, { key: 'start-2', app: two.app }),
    ]);
    expect(both[0]?.answer.body).toBe(both[1]?.answer.body);
    expect(await count()).toHaveLength(2);
  });

  it('is limited for one install, and for one address (plan 3.10)', async () => {
    const install_id = randomUUID();
    await used('device_code.create', 'account', install_id, 10, 900);
    // However it writes its ID.
    const install = (await start({ install_id: install_id.toUpperCase() })).answer;
    const ip = '203.0.113.60';
    await used('device_code.create', 'ip', ip, 60, 900);
    const address = (await start({}, { ip })).answer;
    for (const refused of [install, address]) {
      expect([refused.statusCode, code(refused)]).toEqual([429, 'rate_limited']);
      expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    }
    expect((await start()).answer.statusCode).toBe(200);
  });
});

describe('POST /v1/game/token (plan 8.2, RFC 8628)', () => {
  it('answers authorization_pending until a person decides, then the tokens, once', async () => {
    const activation = await start();
    const waiting = await poll(activation);
    expect(waiting.statusCode).toBe(400);
    expect(waiting.json()).toEqual({
      error: {
        code: 'authorization_pending',
        message: GAME_ERRORS.authorization_pending.message,
        requestId: expect.any(String) as string,
      },
    });
    expect(await decide(activation.codes.user_code, 'approve')).toEqual({ status: 'approved' });
    // At once, though the last poll was a moment ago.
    const tokens = await poll(activation);
    expect(tokens.statusCode).toBe(200);
    expect(tokens.json()).toEqual({ ...TOKENS, expires_in: 1 });
    const again = await poll(activation);
    expect([again.statusCode, code(again)]).toEqual([400, 'invalid_grant']);
    expect(issued).toBe(1);
  });

  it('asks for the licence agreement in force, before anybody approves (plan 8.1)', async () => {
    const activation = await start();
    const said = async (eula_version: string | null, key?: string) => {
      ahead += 5_000;
      const answer = await poll(activation, { eula_version, ...(key ? { key } : {}) });
      return [answer.statusCode, code(answer)];
    };
    expect(await said(null)).toEqual([403, 'eula_required']);
    for (const other of ['1.1.0', '1.3.0', '1.2.0-draft']) {
      expect(await said(other)).toEqual([403, 'eula_outdated']);
    }
    expect(await said(EULA.version)).toEqual([400, 'authorization_pending']);
    // Nor does an approval change that. The code is not used up, and the key not taken.
    await decide(activation.codes.user_code, 'approve');
    expect(await said(null, 'one-key')).toEqual([403, 'eula_required']);
    expect(await said('1.1.0', 'one-key')).toEqual([403, 'eula_outdated']);
    expect(issued).toBe(0);
    expect(await said(EULA.version, 'one-key')).toEqual([200, undefined]);
    // What is wrong with the code itself comes first: another version would not help.
    expect(await said(null)).toEqual([400, 'invalid_grant']);
  });

  it('answers slow_down to a poll sooner than the interval, on any api process', async () => {
    const activation = await start();
    expect(code(await poll(activation))).toBe('authorization_pending');
    const early = await poll(activation, { app: two.app });
    expect([early.statusCode, code(early)]).toEqual([400, 'slow_down']);
    expect(early.headers['retry-after']).toBe('10');
    ahead += 3_000;
    expect(code(await poll(activation))).toBe('slow_down');
    ahead += 10_000;
    expect(code(await poll(activation, { app: two.app }))).toBe('authorization_pending');
    // Two at the same moment are one poll and one that came too soon.
    ahead += 5_000;
    const both = await Promise.all([poll(activation), poll(activation, { app: two.app })]);
    expect(both.map(code).sort()).toEqual(['authorization_pending', 'slow_down']);
  });

  it('answers slow_down, not rate_limited, to an address over its limit (plan 3.10)', async () => {
    const [activation, ip] = [await start(), '203.0.113.61'];
    await used('device_code.poll', 'ip', ip, 600, 60);
    const refused = await poll(activation, { ip });
    expect([refused.statusCode, code(refused)]).toEqual([400, 'slow_down']);
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    expect(code(await poll(activation))).toBe('authorization_pending');
  });

  it('answers expired_token after 15 minutes, and access_denied to "That\'s not me"', async () => {
    const late = await start();
    ahead += 899_000;
    expect(code(await poll(late))).toBe('authorization_pending');
    ahead += 2_000;
    expect(code(await poll(late))).toBe('expired_token');
    ahead = 0;
    const denied = await start();
    expect(await decide(denied.codes.user_code, 'deny')).toEqual({ status: 'denied' });
    const refused = await poll(denied);
    expect([refused.statusCode, code(refused)]).toEqual([400, 'access_denied']);
  });

  it('answers invalid_grant to a code that is made up, or from another install', async () => {
    const activation = await start();
    const made = { ...activation.codes, device_code: `spd_${'A'.repeat(64)}` };
    for (const wrong of [
      { ...activation, codes: made },
      { ...activation, codes: { ...made, device_code: 'example.device.code' } },
      { ...activation, install_id: randomUUID() },
    ]) {
      const refused = await poll(wrong);
      expect([refused.statusCode, code(refused)]).toEqual([400, 'invalid_grant']);
    }
    expect(code(await poll(activation))).toBe('authorization_pending');
  });

  it('AT-10 gives the same tokens again when the answer was lost on the way', async () => {
    const activation = await start();
    // One key for every poll of one device code, as the contract asks.
    const key = 'poll-of-this-code';
    expect(code(await poll(activation, { key }))).toBe('authorization_pending');
    expect(code(await poll(activation, { key }))).toBe('slow_down');
    await decide(activation.codes.user_code, 'approve');
    const [first, second] = await Promise.all([
      poll(activation, { key }),
      poll(activation, { key, app: two.app }),
    ]);
    const third = await poll(activation, { key });
    expect(first?.statusCode).toBe(200);
    expect(second?.body).toBe(first?.body);
    expect(third.body).toBe(first?.body);
    expect(issued).toBe(1);
  });

  it('keeps the code when its licence gives no tokens now, or when making them fails', async () => {
    const activation = await start();
    await decide(activation.codes.user_code, 'approve');
    const working = issue;
    issue = async () => gameError('licence_suspended');
    const refused = await poll(activation);
    expect([refused.statusCode, code(refused)]).toEqual([403, 'licence_suspended']);
    issue = async () => Promise.reject(new Error('the database went away'));
    expect((await poll(activation)).statusCode).toBe(500);
    issue = working;
    expect((await poll(activation)).statusCode).toBe(200);
  });

  it('writes neither code to a log line', () => {
    const log = lines.join('');
    // Every request above, the ones that failed inside included.
    expect(log).toContain('"url":"/v1/game/device-codes"');
    expect(log).toContain('"url":"/v1/game/token"');
    expect(log).toContain('the database went away');
    expect(log).not.toMatch(/spd_/);
    expect(log).not.toMatch(/user_code|device_code"|Living room/);
  });
});
