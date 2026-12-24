import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';

import type { GameErrorCode, LicenceKind } from '@sp/api-contract';
import { createRateLimiter, giveFirstLicence, migrate } from '@sp/db';
import { Keyring, rateLimitHash, SigningKey, signingKeyId, TrustedKeys } from '@sp/domain';
import { signLicenceToken, type LicenceKeys } from '@sp/domain/game';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll } from 'vitest';

import { buildServer, type ApiServer } from '../server';
import { gameApi } from './index';

/** Somebody's copy of a game. */
export interface TestLicence {
  userId: string;
  entitlementId: string;
  gameId: string;
}

/** An install that is activated under a licence. */
export interface TestDevice {
  installId: string;
  entitlementId: string;
  /** What it sends as `Authorization: Bearer`. */
  token: string;
}

/** One api process, as main.ts builds it. */
export interface TestProcess {
  app: ApiServer;
  /** Its connections, as the application role. */
  sql: postgres.Sql;
}

/**
 * The game API for the calling test file: a database of its own, two api processes on it, and one
 * clock for both, which stands still until a test sets it.
 */
export function useGameApi() {
  const db = useTestDatabase();
  const keyring = new Keyring(new Map([[1, randomBytes(32)]]));
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 });
  const key = new SigningKey(signingKeyId('licence', privateKey), privateKey);
  const keys: LicenceKeys = { key, trusted: new TrustedKeys([key]), issuer: 'streamerpay-test' };
  const lines: string[] = [];
  const clock = { now: new Date('2027-03-01T10:00:00Z') };
  const processes: TestProcess[] = [];

  const start = (): TestProcess => {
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
      rateLimiter: { check: (route, subject) => limiter.check(route, subject, clock.now) },
      game: gameApi({
        sql,
        sealing: keyring,
        publicOrigin: 'https://streamerpay.example',
        eula: { version: '1.2.0', url: 'https://streamerpay.example/terms/game-licence' },
        builds: null,
        keys,
        clock: () => clock.now,
      }),
    });
    return { app, sql };
  };
  beforeAll(async () => {
    await migrate(db.url);
    processes.push(start(), start());
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    for (const { app, sql } of processes) {
      await app.close();
      await sql.end();
    }
  });

  /** One of the two api processes. */
  const process = (at: 0 | 1 = 0): TestProcess => {
    const found = processes[at];
    if (!found) throw new Error('the api processes are only there inside tests and hooks');
    return found;
  };

  /** Somebody new with a copy of the horror game. */
  async function licence(
    kind: Exclude<LicenceKind, 'purchase' | 'playtest'> = 'review',
  ): Promise<TestLicence> {
    const email = `${randomUUID()}@player.test`;
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    const userId = user?.id ?? '';
    const [made] = await db.sql<{ id: string; game_id: string }[]>`
      INSERT INTO entitlements (user_id, game_id, kind)
      SELECT ${userId}, id, ${kind} FROM games WHERE slug = 'horror'
      RETURNING id, game_id
    `;
    return { userId, entitlementId: made?.id ?? '', gameId: made?.game_id ?? '' };
  }

  /** An install of the game under this licence, with a licence token that starts now. */
  async function device(
    { userId, entitlementId, gameId }: TestLicence,
    installId: string = randomUUID(),
  ): Promise<TestDevice> {
    await db.sql`
      INSERT INTO devices (install_id, user_id, game_id, entitlement_id, platform, device_name)
      VALUES (${installId}, ${userId}, ${gameId}, ${entitlementId}, 'windows', 'PC')
    `;
    const activation = { id: randomUUID(), gameId, installId, entitlementId };
    const given = await process().sql.begin((tx) =>
      giveFirstLicence(tx, activation, key.kid, clock.now),
    );
    if (given.status !== 'given') throw new Error(given.status);
    const { refreshToken: _, ...claims } = given.licence;
    return {
      installId,
      entitlementId,
      token: signLicenceToken({ ...claims, issuer: keys.issuer }, key),
    };
  }

  /** A POST under /v1/game, from this device or from one with no licence. */
  const post = (
    from: TestDevice | null,
    path: string,
    payload: object,
    { key: name, at }: { key?: string; at?: 0 | 1 } = {},
  ) =>
    process(at).app.inject({
      method: 'POST',
      url: `/v1/game${path}`,
      payload,
      headers: {
        ...(from ? { authorization: `Bearer ${from.token}` } : {}),
        ...(name ? { 'idempotency-key': name } : {}),
      },
    });

  return { db, clock, lines, process, licence, device, post };
}

/** The contract's code for what went wrong, or undefined for a success. */
export const errorCode = (answer: { json: () => unknown }): GameErrorCode | undefined =>
  (answer.json() as { error?: { code: GameErrorCode } }).error?.code;
