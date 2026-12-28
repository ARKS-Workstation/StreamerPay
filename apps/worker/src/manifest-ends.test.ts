import { generateKeyPairSync, randomUUID } from 'node:crypto';

import { createAlerter, migrate, publishRelease, registerRelease } from '@sp/db';
import { seedStreamer } from '@sp/db/fixtures';
import { publicSigningKey, SigningKey, signingKeyId } from '@sp/domain';
import {
  buildManifest,
  buildObjectKey,
  loadReleaseKeys,
  signManifest,
  type ReleaseKeys,
} from '@sp/domain/game';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { JobContext } from './jobs';
import { manifestEndsJob } from './manifest-ends';

/** The alert before the manifest that players have ends (plan 8.4). */
describe('a signed manifest that is about to end', { timeout: 60_000 }, () => {
  const db = useTestDatabase();
  const day = (iso: string) => new Date(`${iso}T12:00:00Z`);
  let app: postgres.Sql;
  let signer: SigningKey;
  let keys: ReleaseKeys;
  let now = day('2027-06-01');
  /** What the founders were told. */
  const told: string[] = [];

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 });
    signer = new SigningKey(signingKeyId('release', privateKey), privateKey);
    keys = loadReleaseKeys({
      release: [publicSigningKey(signer.kid, 'current', signer.publicKey)],
      licence: [],
    });
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(() => app.end({ timeout: 5 }));

  /** Signs a build until a day and publishes it, as `release-cli` and a founder do. */
  async function publish(
    version: string,
    seq: number,
    ends: Date,
    {
      channel = 'stable',
      key = signer,
    }: { channel?: 'stable' | 'playtest'; key?: SigningKey } = {},
  ): Promise<void> {
    const target = { game: 'horror', platform: 'windows', channel, version } as const;
    const sha256 = 'ab'.repeat(32);
    const bytes = buildManifest({
      ...{ ...target, sha256, required: false, minSupported: '1.0.0', size: 1, notes: '' },
      ...{ issuedAt: day('2026-06-20'), expiresAt: ends, manifestSeq: seq },
    });
    const signed = signManifest(bytes, key);
    const by = { founderId: randomUUID(), now };
    const made = await registerRelease(
      app,
      {
        ...{ ...target, sha256, manifestSeq: seq, required: false, minSupported: '1.0.0' },
        ...{ sizeBytes: 1, objectKey: buildObjectKey({ ...target, sha256 }, 'zip') },
        ...{ manifest: bytes, signature: Buffer.from(signed.sig_b64, 'base64'), keyId: key.kid },
      },
      { ...by, releaseTokenId: randomUUID() },
    );
    if (made.status !== 'registered') throw new Error(made.status);
    await db.sql`UPDATE releases SET hash_verified_at = ${now} WHERE id = ${made.id}`;
    const { status } = await publishRelease(app, { ...by, releaseId: made.id, reason: 'Patch' });
    expect(status).toBe('published');
  }

  const run = async () => {
    const lines: Record<string, unknown>[] = [];
    const log = { warn: (line: Record<string, unknown>) => lines.push(line) };
    const alerter = createAlerter(
      app,
      async ({ title }) => {
        told.push(title);
      },
      { clock: () => now },
    );
    const { handler } = manifestEndsJob(app, alerter, { keys, clock: () => now });
    await handler({}, { log } as unknown as JobContext);
    return lines;
  };
  const open = async () =>
    (
      await db.sql<{ key: string }[]>`
        SELECT key FROM alert_incidents WHERE cleared_at IS NULL ORDER BY key
      `
    ).map(({ key }) => key);
  /** Somebody has a playtest copy of the horror game. */
  const givePlaytestCopy = async () => {
    const { userId, creatorId } = await seedStreamer(db.sql, 'playtester');
    await db.sql`UPDATE creators SET tier = 'full' WHERE id = ${creatorId}`;
    await db.sql`
      INSERT INTO channels (creator_id, platform, platform_channel_id, verified_via)
      VALUES (${creatorId}, 'twitch', '7001', 'oauth')
    `;
    await db.sql`
      INSERT INTO entitlements (user_id, game_id, kind)
      SELECT ${userId}, id, 'playtest' FROM games WHERE slug = 'horror'
    `;
  };

  it('is an alert for each channel, 30 days before, and over once a newer one is out', async () => {
    await givePlaytestCopy();
    await publish('1.2.0', 1, day('2027-07-01'));
    await publish('1.3.0', 1, day('2027-07-10'), { channel: 'playtest' });
    now = new Date(day('2027-06-01').getTime() - 1);
    await run();
    expect(await open()).toEqual([]);

    now = day('2027-06-01');
    expect(await run()).toEqual([
      { raised: ['manifest_ending:horror:windows:stable'], cleared: [] },
    ]);
    expect(told).toEqual([
      'The signature of horror 1.2.0 (windows, stable) ends on 2027-07-01: sign it again',
    ]);
    // Every hour after that it is the same incident, and nobody is told again.
    expect(await run()).toEqual([]);
    now = day('2027-06-11');
    await run();
    expect(await open()).toEqual([
      'manifest_ending:horror:windows:playtest',
      'manifest_ending:horror:windows:stable',
    ]);
    expect(told).toHaveLength(2);

    // Nobody signed it. The founders hear of it once more in its last week.
    now = new Date(day('2027-06-24').getTime() - 1);
    expect(await run()).toEqual([]);
    now = day('2027-06-24');
    expect(await run()).toEqual([
      {
        raised: [
          'manifest_ending:horror:windows:stable:week',
          'manifest_ending:horror:windows:playtest',
        ],
        cleared: ['manifest_ending:horror:windows:stable'],
      },
    ]);
    expect(told.slice(2)).toEqual([
      'The signature of horror 1.2.0 (windows, stable) ends on 2027-07-01: sign it again',
    ]);
    expect(await run()).toEqual([]);

    // The same build signed again. Registered it changes nothing; players have to get it.
    await publish('1.2.0', 2, day('2028-06-10'));
    expect(await run()).toEqual([
      {
        raised: ['manifest_ending:horror:windows:playtest'],
        cleared: ['manifest_ending:horror:windows:stable:week'],
      },
    ]);
    expect(told).toHaveLength(3);
  });

  it('is told of again at its end, holds on after it, and is none for one that is not ours', async () => {
    now = new Date(day('2027-07-10').getTime() - 1);
    await run();
    expect(await open()).toEqual(['manifest_ending:horror:windows:playtest:week']);
    now = day('2027-07-10');
    await run();
    expect(await open()).toEqual(['manifest_ending:horror:windows:playtest:over']);
    expect(told.slice(3)).toEqual(
      ['ends', 'ended'].map(
        (when) =>
          `The signature of horror 1.3.0 (windows, playtest) ${when} on 2027-07-10: sign it again`,
      ),
    );
    now = day('2027-07-11');
    expect(await run()).toEqual([]);
    expect(await open()).toEqual(['manifest_ending:horror:windows:playtest:over']);
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 });
    const stranger = new SigningKey(signingKeyId('release', privateKey), privateKey);
    await publish('1.4.0', 2, day('2027-07-12'), { channel: 'playtest', key: stranger });
    await run();
    expect(await open()).toEqual([]);
  });

  it('is none for a playtest that nobody has a copy of any more', async () => {
    now = day('2027-08-01');
    await publish('1.5.0', 3, day('2027-08-20'), { channel: 'playtest' });
    await run();
    expect(await open()).toEqual(['manifest_ending:horror:windows:playtest']);
    // The playtest is over, and its last build stays where it was.
    await db.sql`UPDATE entitlements SET status = 'revoked', revoked_at = ${now}`;
    await run();
    expect(await open()).toEqual([]);
    now = day('2027-09-01');
    const before = told.length;
    await run();
    expect(await open()).toEqual([]);
    expect(told).toHaveLength(before);
  });
});
