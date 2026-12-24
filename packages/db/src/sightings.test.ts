import { deviceHash, generateKeyEntry, hashIp, newDeviceId, parseKeyring } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { recordSighting, SIGHTINGS_PER_DAY, type Sighting } from './sightings';
import { seedCreator, useMigratedDatabase } from './test-helpers';

/** A streamer's own browsers and networks (plan 13) on a real database, as the app role. */

describe('dashboard sightings', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  let maya = '';
  let alex = '';
  const keyring = parseKeyring(generateKeyEntry(3), { min: 32, max: 64 }, 'IP_HASH_KEYS');
  const START = new Date('2027-03-01T18:00:42.500Z');
  const laptop = deviceHash(newDeviceId());
  const home = hashIp(keyring, '203.0.113.7');

  beforeAll(async () => {
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    ({ userId: maya } = await seedCreator(db.sql, 'maya'));
    ({ userId: alex } = await seedCreator(db.sql, 'alex'));
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  beforeEach(async () => {
    await db.sql`TRUNCATE account_sightings`;
  });

  const see = (sighting: Partial<Sighting> = {}) =>
    recordSighting(app, {
      userId: maya,
      at: START,
      ip: home,
      deviceHash: laptop,
      ...sighting,
    });
  const rows = () => db.sql`
    SELECT user_id, kind, value_hash, key_version, seen_at FROM account_sightings
    ORDER BY seen_at, user_id, kind
  `;

  it('keeps the browser and the network, each with when it was first seen that day', async () => {
    expect(await see()).toBe(2);
    expect(await see({ at: new Date('2027-03-01T23:59:59.999Z') })).toBe(0);
    expect(await rows()).toEqual([
      { user_id: maya, kind: 'device', value_hash: laptop, key_version: null, seen_at: START },
      { user_id: maya, kind: 'ip', value_hash: home.hash, key_version: 3, seen_at: START },
    ]);
    // The next day in UTC, whatever zone the database speaks.
    expect(await see({ at: new Date('2027-03-02T00:00:00.000Z') })).toBe(2);
  });

  it('keeps what there is: no address without a trusted proxy, no device without a cookie', async () => {
    expect(await see({ ip: null })).toBe(1);
    expect(await see({ deviceHash: null })).toBe(1);
    expect(await see({ ip: null, deviceHash: null, userId: alex })).toBe(0);
    expect((await rows()).map((row) => row.kind)).toEqual(['device', 'ip']);
  });

  it('keeps the same browser for each account that used it: that is what the checks look for', async () => {
    expect(await see()).toBe(2);
    expect(await see({ userId: alex })).toBe(2);
  });

  it('writes each once when two pages open at the same moment', async () => {
    const written = await Promise.all(Array.from({ length: 6 }, () => see()));
    expect(written.reduce((sum, count) => sum + count, 0)).toBe(2);
  });

  it('stops at what a person could have in a day, and starts again after it', async () => {
    for (let i = 0; i < SIGHTINGS_PER_DAY + 5; i += 1) {
      await see({ ip: null, deviceHash: deviceHash(newDeviceId()) });
    }
    expect(await rows()).toHaveLength(SIGHTINGS_PER_DAY);
    expect(await see({ userId: alex })).toBe(2);
    expect(await see({ at: new Date(START.getTime() + 24 * 3600_000) })).toBe(2);
  });

  it('cannot be changed or deleted by the application', async () => {
    await see();
    await expect(app`UPDATE account_sightings SET seen_at = now()`).rejects.toThrow(
      /permission denied/,
    );
    await expect(app`DELETE FROM account_sightings`).rejects.toThrow(/permission denied/);
  });
});
