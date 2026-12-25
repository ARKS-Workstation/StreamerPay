import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';

import type { GameErrorCode, LicenceKind } from '@sp/api-contract';
import { createRateLimiter, createSwitchReader, giveFirstLicence, migrate } from '@sp/db';
import { Keyring, rateLimitHash, SigningKey, signingKeyId, TrustedKeys } from '@sp/domain';
import { signLicenceToken, type LicenceKeys } from '@sp/domain/game';
import { spacesStorage } from '@sp/integrations';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll } from 'vitest';

import { buildServer, type ApiServer } from '../server';
import { gameApi, type GameApiOptions } from './index';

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

/** Signs URLs for the `crash-logs` bucket, which the tests never talk to. */
export const CRASH_LOGS_SECRET = 'not-a-real-secret-key-for-the-tests-only';
const crashLogs = spacesStorage({
  endpoint: 'https://ams3.digitaloceanspaces.com',
  region: 'us-east-1',
  bucket: 'sp-crash-logs',
  accessKeyId: 'NOTAREALKEYID',
  secretAccessKey: CRASH_LOGS_SECRET,
});

const eula = { version: '1.2.0', url: 'https://streamerpay.example/terms/game-licence' };

function newLicenceKey(): SigningKey {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 });
  return new SigningKey(signingKeyId('licence', privateKey), privateKey);
}

/**
 * The game API for the calling test file: a database of its own, two api processes on it, and one
 * clock for both, which stands still until a test sets it. A test can bring its own licence key, and
 * what the api is given beside the database.
 */
export function useGameApi({
  key = newLicenceKey(),
  ...given
}: { key?: SigningKey } & Partial<Pick<GameApiOptions, 'eula' | 'builds' | 'crashLogs'>> = {}) {
  const db = useTestDatabase();
  const keyring = new Keyring(new Map([[1, randomBytes(32)]]));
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
      // Read each time: a test need not wait for the cache.
      switches: createSwitchReader(sql, { ttlMs: 0 }),
      game: gameApi({
        sql,
        sealing: keyring,
        publicOrigin: 'https://streamerpay.example',
        ...{ eula, builds: null, crashLogs, ...given },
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

  /** Somebody new with a copy of the horror game; a creator, where the kind of copy needs one. */
  async function licence(kind: LicenceKind = 'review'): Promise<TestLicence> {
    const email = `${randomUUID()}@player.test`;
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    const userId = user?.id ?? '';
    if (kind === 'creator') await makeCreator(userId, 'limited');
    if (kind === 'playtest') {
      // Playtest copies go to creators of the full tier while a playtest runs (P14).
      await makeCreator(userId, 'full');
      await startPlaytest();
    }
    const orderId = kind === 'purchase' ? await order(userId) : null;
    const [made] = await db.sql<{ id: string; game_id: string }[]>`
      INSERT INTO entitlements (user_id, game_id, kind, order_id)
      SELECT ${userId}, id, ${kind}, ${orderId} FROM games WHERE slug = 'horror'
      RETURNING id, game_id
    `;
    return { userId, entitlementId: made?.id ?? '', gameId: made?.game_id ?? '' };
  }
  /** A paid order for the horror game. */
  async function order(userId: string): Promise<string> {
    const [paid] = await db.sql<{ id: string }[]>`
      INSERT INTO orders (buyer_user_id, game_id, status, list_price_cents, discount_cents,
                          price_cents, snapshot, tax_cents, total_cents, fee_cents, n_cents,
                          attribution, paid_at)
      SELECT ${userId}, id, 'paid', 2999, 0, 2999, '{}', 0, 2999, 159, 2840, 'no_code', ${clock.now}
      FROM games WHERE slug = 'horror'
      RETURNING id
    `;
    return paid?.id ?? '';
  }
  /** Makes somebody a creator whose account works: with a channel, a code and the terms agreed to. */
  async function makeCreator(userId: string, tier: 'limited' | 'full'): Promise<void> {
    const handle = `c${userId.replaceAll('-', '').slice(-19)}`;
    await db.sql`
      WITH creator AS (
        INSERT INTO creators (user_id, handle, tier) VALUES (${userId}, ${handle}, ${tier})
        RETURNING id),
      channel AS (
        INSERT INTO channels (creator_id, platform, platform_channel_id, verified_via)
        SELECT id, 'twitch', ${userId}, 'oauth' FROM creator),
      agreed AS (
        INSERT INTO terms_acceptances (user_id, document, version)
        VALUES (${userId}, 'creator', '1.0'))
      INSERT INTO creator_codes (creator_id, code, is_primary)
      SELECT id, ${handle}, true FROM creator
    `;
  }
  async function startPlaytest(): Promise<void> {
    await db.sql`
      UPDATE games
      SET status = 'playtest', playtest_ends_at = ${new Date(clock.now.getTime() + 30 * 86_400_000)}
      WHERE slug = 'horror'
    `;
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
    { key: name, at, ip }: { key?: string; at?: 0 | 1; ip?: string } = {},
  ) =>
    process(at).app.inject({
      method: 'POST',
      url: `/v1/game${path}`,
      payload,
      headers: {
        ...(from ? { authorization: `Bearer ${from.token}` } : {}),
        ...(name ? { 'idempotency-key': name } : {}),
        ...(ip ? { 'do-connecting-ip': ip } : {}),
      },
    });

  /** A GET under /v1/game. */
  const get = (from: TestDevice | null, path: string, at: 0 | 1 = 0) =>
    process(at).app.inject({
      method: 'GET',
      url: `/v1/game${path}`,
      headers: from ? { authorization: `Bearer ${from.token}` } : {},
    });

  return { db, clock, lines, process, licence, device, post, get };
}

/** The contract's code for what went wrong, or undefined for a success. */
export const errorCode = (answer: { json: () => unknown }): GameErrorCode | undefined =>
  (answer.json() as { error?: { code: GameErrorCode } }).error?.code;
