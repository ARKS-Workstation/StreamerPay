import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';

import { SignedManifest, type LicenceKind } from '@sp/api-contract';
import { giveFirstLicence, migrate, publishRelease, registerRelease } from '@sp/db';
import { Keyring, SigningKey, signingKeyId, TrustedKeys } from '@sp/domain';
import {
  acceptManifest,
  buildManifest,
  buildObjectKey,
  signLicenceToken,
  signManifest,
  type LicenceKeys,
  type ReleaseTarget,
} from '@sp/domain/game';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { Value } from 'typebox/value';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildServer, type ApiServer } from '../server';
import { gameApi } from './index';

const db = useTestDatabase();

const keyOf = (use: 'licence' | 'release') => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 });
  return new SigningKey(signingKeyId(use, privateKey), privateKey);
};
/** The company's release key, which the api has never seen: it is offline (P12). */
const releaseKey = keyOf('release');
const licenceKey = keyOf('licence');
const keys: LicenceKeys = {
  key: licenceKey,
  trusted: new TrustedKeys([licenceKey]),
  issuer: 'streamerpay-test',
};

let sql: postgres.Sql;
let app: ApiServer;
/** One licence of each kind for the horror game, and the token one of its devices holds. */
const KINDS = ['purchase', 'creator', 'playtest', 'review'] as const;
const licences = {} as Record<LicenceKind, { entitlementId: string; token: string }>;
beforeAll(async () => {
  await migrate(db.url);
  sql = postgres(db.url, {
    prepare: false,
    max: 5,
    connection: { options: '-c role=sp_app' },
    onnotice: () => undefined,
  });
  app = buildServer({
    logStream: { write: () => undefined },
    game: gameApi({
      sql,
      sealing: new Keyring(new Map([[1, randomBytes(32)]])),
      publicOrigin: 'https://streamerpay.example',
      eula: { version: '1.2.0', url: 'https://streamerpay.example/terms/game-licence' },
      keys,
    }),
  });
  await db.sql`
    UPDATE games SET status = 'playtest', playtest_ends_at = now() + interval '30 days'
    WHERE slug = 'horror'
  `;
  for (const kind of KINDS) licences[kind] = await licence(kind);
}, DATABASE_HOOK_TIMEOUT_MS);
afterAll(async () => {
  await app.close();
  await sql.end();
});

/** Somebody with a licence of this kind, activated on one device. */
async function licence(kind: LicenceKind) {
  const email = `${kind}@player.test`;
  const [user] = await db.sql<{ id: string }[]>`
    INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
  `;
  const userId = user?.id ?? '';
  if (kind === 'playtest') {
    // Playtest copies go to creators of the full tier with a verified channel (P14).
    await db.sql`
      WITH creator AS (
        INSERT INTO creators (user_id, handle, tier) VALUES (${userId}, 'playtester', 'full')
        RETURNING id)
      INSERT INTO channels (creator_id, platform, platform_channel_id, verified_via)
      SELECT id, 'twitch', '4711', 'oauth' FROM creator
    `;
  }
  const [order] =
    kind === 'purchase'
      ? await db.sql<{ id: string }[]>`
          INSERT INTO orders (buyer_user_id, game_id, status, list_price_cents, discount_cents,
                              price_cents, snapshot, tax_cents, total_cents, fee_cents, n_cents,
                              attribution, paid_at)
          SELECT ${userId}, id, 'paid', 2999, 0, 2999, '{}', 0, 2999, 159, 2840, 'no_code', now()
          FROM games WHERE slug = 'horror'
          RETURNING id
        `
      : [];
  const installId = randomUUID();
  const [made] = await db.sql<{ id: string; game_id: string }[]>`
    INSERT INTO entitlements (user_id, game_id, kind, order_id)
    SELECT ${userId}, id, ${kind}, ${order?.id ?? null} FROM games WHERE slug = 'horror'
    RETURNING id, game_id
  `;
  const [entitlementId, gameId] = [made?.id ?? '', made?.game_id ?? ''];
  await db.sql`
    INSERT INTO devices (install_id, user_id, game_id, entitlement_id, platform, device_name)
    VALUES (${installId}, ${userId}, ${gameId}, ${entitlementId}, 'windows', 'PC')
  `;
  const given = await sql.begin((tx) =>
    giveFirstLicence(
      tx,
      { id: randomUUID(), gameId, installId, entitlementId },
      licenceKey.kid,
      new Date(),
    ),
  );
  if (given.status !== 'given') throw new Error(given.status);
  const { refreshToken: _, ...claims } = given.licence;
  return {
    entitlementId,
    token: signLicenceToken({ ...claims, issuer: keys.issuer }, licenceKey),
  };
}

let sequence = 0;
/** A release as `release-cli` signs and registers it, verified and published unless told not to. */
async function release(
  target: ReleaseTarget,
  version: string,
  { verified = true, published = true } = {},
): Promise<SignedManifest> {
  sequence += 1;
  const now = new Date();
  const build = {
    ...target,
    version,
    required: false,
    minSupported: '1.0.0',
    sha256: randomBytes(32).toString('hex'),
    manifestSeq: sequence,
  };
  const manifest = buildManifest({
    ...build,
    size: 5_368_709_120,
    notes: 'Doors open the other way now.',
    issuedAt: now,
    expiresAt: new Date(now.getTime() + 86_400_000),
  });
  const signed = signManifest(manifest, releaseKey);
  const registered = await registerRelease(
    sql,
    {
      ...build,
      sizeBytes: 5_368_709_120,
      objectKey: buildObjectKey(build, 'zip'),
      manifest,
      signature: Buffer.from(signed.sig_b64, 'base64'),
      keyId: signed.key_id,
    },
    { founderId: randomUUID(), releaseTokenId: randomUUID(), now },
  );
  if (registered.status !== 'registered') throw new Error(registered.status);
  if (verified) {
    await db.sql`UPDATE releases SET hash_verified_at = ${now} WHERE id = ${registered.id}`;
  }
  if (published) {
    const { status } = await publishRelease(sql, {
      releaseId: registered.id,
      founderId: randomUUID(),
      reason: 'Patch day',
      now,
    });
    expect(status).toBe('published');
  }
  return signed;
}

const error = (answer: { json: () => unknown }) =>
  (answer.json() as { error?: { code: string } }).error?.code;

describe('GET /v1/game/{game}/manifest (plan 8.2, 8.4)', () => {
  const manifest = (
    kind: LicenceKind | null,
    query: Record<string, string> = {},
    game = 'horror',
  ) =>
    app.inject({
      method: 'GET',
      url: `/v1/game/${game}/manifest`,
      query: { platform: 'windows', channel: 'stable', version: '1.0.0', ...query },
      headers: kind ? { authorization: `Bearer ${licences[kind].token}` } : {},
    });
  /** What a licence of each kind hears of a channel. */
  const answers = async (channel: string, platform: string) =>
    Object.fromEntries(
      await Promise.all(
        KINDS.map(async (kind) => {
          const answer = await manifest(kind, { channel, platform });
          return [kind, answer.statusCode === 200 ? 'manifest' : error(answer)] as const;
        }),
      ),
    );

  it('gives the latest published release, in the very bytes that were signed', async () => {
    const target = { game: 'horror', platform: 'windows', channel: 'stable' } as const;
    expect(error(await manifest('purchase'))).toBe('release_not_found');
    const first = await release(target, '1.1.0');
    const second = await release(target, '1.2.0');
    await release(target, '1.3.0', { published: false });
    await release(target, '1.4.0', { verified: false, published: false });

    const answer = await manifest('purchase', { version: '1.1.0' });
    expect(answer.statusCode).toBe(200);
    expect(answer.headers['cache-control']).toBe('no-store');
    const signed = answer.json<SignedManifest>();
    expect(Value.Check(SignedManifest, signed)).toBe(true);
    expect(signed).toEqual(second);
    // As a game checks it, with the release key it ships with and the sequence it knows.
    const accepted = acceptManifest(signed, {
      trusted: new TrustedKeys([releaseKey]),
      target,
      now: new Date(),
      lastSeq: 1,
    });
    expect(accepted).toMatchObject({ ok: true, manifest: { version: '1.2.0', manifest_seq: 2 } });

    // Back to the first build: the newest manifest counts, not the highest version.
    const back = await release(target, '1.1.1');
    expect((await manifest('purchase')).json()).toEqual(back);
    expect(back).not.toEqual(first);
  });

  it('gives each channel to the licences that follow it, and its own releases', async () => {
    const none = Object.fromEntries(KINDS.map((kind) => [kind, 'wrong_licence_kind']));
    const all = Object.fromEntries(KINDS.map((kind) => [kind, 'manifest']));
    // Refused before there is a release and after: a channel's plans are nobody else's business.
    for (const published of [false, true]) {
      if (published) {
        for (const channel of ['stable', 'playtest', 'early'] as const) {
          await release({ game: 'horror', platform: 'macos', channel }, `2.0.0-${channel}`);
        }
      }
      expect(await answers('playtest', 'macos')).toEqual({
        ...none,
        playtest: published ? 'manifest' : 'release_not_found',
      });
      // Nobody can ask for early builds yet (M4.14).
      expect(await answers('early', 'macos')).toEqual(none);
    }
    expect(await answers('stable', 'macos')).toEqual(all);

    const versionOf = async (channel: string) => {
      const answer = await manifest('playtest', { platform: 'macos', channel });
      const { payload_b64 } = answer.json<SignedManifest>();
      const read = JSON.parse(Buffer.from(payload_b64, 'base64').toString()) as { version: string };
      return read.version;
    };
    expect(await versionOf('stable')).toBe('2.0.0-stable');
    expect(await versionOf('playtest')).toBe('2.0.0-playtest');
  });

  it('is only for a live licence of that game, and for a request as the contract has it', async () => {
    expect(error(await manifest(null))).toBe('licence_required');
    expect(error(await manifest('review', {}, 'cozy'))).toBe('wrong_game');
    const wrong: Record<string, string>[] = [
      { platform: 'linux' },
      { channel: 'nightly' },
      { version: 'latest' },
      { version: '' },
    ];
    for (const query of wrong) {
      expect(error(await manifest('review', query))).toBe('invalid_request');
    }
    await db.sql`
      UPDATE entitlements SET status = 'suspended' WHERE id = ${licences.review.entitlementId}
    `;
    expect(error(await manifest('review'))).toBe('licence_suspended');
    await db.sql`
      UPDATE entitlements SET status = 'revoked', revoked_at = now()
      WHERE id = ${licences.review.entitlementId}
    `;
    const ended = await manifest('review');
    expect([ended.statusCode, error(ended)]).toEqual([403, 'licence_ended']);
  });
});
