import { deviceHash, generateKeyEntry, hashIp, newDeviceId, parseKeyring } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { seedCreator, useMigratedDatabase } from './test-helpers';
import { recordVisit, type Visit, type VisitOptions } from './visits';

/** The visit log (plan 9.3, 10.6) on a real database, as the app role. */

describe('the visit log', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  const codes: Record<'MAYA' | 'ALEX', string> = { MAYA: '', ALEX: '' };
  const keyring = parseKeyring(generateKeyEntry(3), { min: 32, max: 64 }, 'IP_HASH_KEYS');
  const START = new Date('2027-03-01T18:00:42.500Z');
  const later = (seconds: number) => new Date(START.getTime() + seconds * 1000);

  beforeAll(async () => {
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    for (const code of ['MAYA', 'ALEX'] as const) {
      const { creatorId } = await seedCreator(db.sql, code.toLowerCase());
      const [row] = await db.sql<{ id: string }[]>`
        INSERT INTO creator_codes (code, creator_id, is_primary) VALUES (${code}, ${creatorId}, true)
        RETURNING id
      `;
      codes[code] = row?.id ?? '';
    }
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  /** A visitor of their own; each `open` is one opening of a link by them. */
  const visitor = (ip = '203.0.113.7') => {
    const device = deviceHash(newDeviceId());
    return (visit: Partial<Visit> = {}, options: Partial<VisitOptions> = {}) =>
      recordVisit(
        app,
        {
          codeId: codes.MAYA,
          tag: null,
          gameSlug: 'horror',
          at: START,
          ip: hashIp(keyring, ip),
          deviceHash: device,
          browserFamily: 'chrome',
          ...visit,
        },
        { knownBy: 'device', reload: false, windowSeconds: 1800, ...options },
      );
  };
  /** A browser that has only just been given its ID. */
  const NEW = { knownBy: null };
  /** Visits keep no device ID, so the address and the browser's family have to do. */
  const NO_ID = { deviceHash: null };
  const BY_ADDRESS = { knownBy: 'address' } as const;

  it('keeps the code, tag, game and minute, the hashes and the browser’s family, and no more', async () => {
    const open = visitor('198.51.100.23');
    const device = deviceHash(newDeviceId());
    expect(await open({ tag: 'video-12', deviceHash: device }, NEW)).toBe(true);
    const [row] = await db.sql`SELECT * FROM visits WHERE device_hash = ${device}`;
    const [game] = await db.sql`SELECT id FROM games WHERE slug = 'horror'`;
    expect(row).toEqual({
      id: expect.any(String),
      code_id: codes.MAYA,
      tracking_tag: 'video-12',
      game_id: game?.id,
      occurred_at: new Date('2027-03-01T18:00:00.000Z'),
      ip_hmac: hashIp(keyring, '198.51.100.23').hash,
      key_version: 3,
      device_hash: device,
      browser_family: 'chrome',
    });
  });

  it('is one line for one browser opening one link again, until the window is over', async () => {
    const open = visitor();
    expect(await open({}, NEW)).toBe(true);
    expect(await open({ at: later(5) })).toBe(false);
    expect(await open({ at: later(29 * 60) })).toBe(false);
    expect(await open({ at: later(31 * 60) })).toBe(true);
    // Another tag, game or code is another link; so is the streamer's own page.
    expect(await open({ tag: 'clip' })).toBe(true);
    expect(await open({ tag: 'clip' })).toBe(false);
    expect(await open({ gameSlug: 'szr' })).toBe(true);
    expect(await open({ codeId: codes.ALEX })).toBe(true);
    expect(await open({ gameSlug: null })).toBe(true);
    expect(await open({ gameSlug: null })).toBe(false);
  });

  it('never counts a reload of a page it has, and counts one it missed', async () => {
    const open = visitor('192.0.2.17');
    for (const [visit, options] of [
      [{}, { reload: true }],
      [
        { ...NO_ID, tag: 'no-id' },
        { ...BY_ADDRESS, reload: true },
      ],
    ] as const) {
      // The first opening was lost to the rate limit, or to a database that was away.
      expect(await open(visit, options)).toBe(true);
      expect(await open({ ...visit, at: later(60) }, options)).toBe(false);
      expect(await open({ ...visit, at: later(40 * 24 * 3600) }, options)).toBe(false);
    }
  });

  it('tells a browser with no device ID by its address and family, for the window', async () => {
    const open = visitor('192.0.2.88');
    expect(await open(NO_ID, BY_ADDRESS)).toBe(true);
    expect(await open({ ...NO_ID, at: later(29 * 60) }, BY_ADDRESS)).toBe(false);
    expect(await open({ ...NO_ID, browserFamily: 'firefox' }, BY_ADDRESS)).toBe(true);
    expect(await open({ ...NO_ID, tag: 'clip' }, BY_ADDRESS)).toBe(true);
    expect(await open({ ...NO_ID, gameSlug: 'szr' }, BY_ADDRESS)).toBe(true);
    expect(await open({ ...NO_ID, at: later(31 * 60) }, BY_ADDRESS)).toBe(true);
    expect(await visitor('192.0.2.89')(NO_ID, BY_ADDRESS)).toBe(true);
    const kept = await db.sql`
      SELECT count(*)::int AS n FROM visits
      WHERE ip_hmac = ${hashIp(keyring, '192.0.2.88').hash} AND device_hash IS NULL
    `;
    expect(kept[0]?.n).toBe(5);
  });

  it('compares nothing for a browser that has just been given its ID, or left no address', async () => {
    // A whole audience behind one address is still many people.
    for (let i = 0; i < 5; i += 1) expect(await visitor('192.0.2.90')({}, NEW)).toBe(true);
    for (let i = 0; i < 3; i += 1) {
      expect(await visitor()({ ...NO_ID, ip: null }, { ...NEW, reload: i > 0 })).toBe(true);
    }
  });

  it('counts a browser that opens a link twice at once a single time', async () => {
    const open = visitor('192.0.2.91');
    for (const again of [() => open(), () => open({ ...NO_ID, gameSlug: 'szr' }, BY_ADDRESS)]) {
      const written = await Promise.all(Array.from({ length: 8 }, again));
      expect(written.filter(Boolean)).toHaveLength(1);
    }
  });

  it('logs nothing for a game nobody knows', async () => {
    expect(await visitor()({ gameSlug: 'nope' }, NEW)).toBe(false);
    expect(await visitor()({ gameSlug: "x' OR true --" }, NEW)).toBe(false);
  });

  it('lets the app add and delete lines, never change one (10.6)', async () => {
    await visitor()({}, NEW);
    await expect(app`UPDATE visits SET tracking_tag = 'x'`).rejects.toThrow(/permission denied/);
    // The retention job's (P20).
    await expect(
      app`DELETE FROM visits WHERE occurred_at < ${START}::timestamptz - interval '90 days'`,
    ).resolves.toHaveLength(0);
  });

  it('finds a browser’s earlier visits by an index, however many a code has', async () => {
    await db.sql`
      INSERT INTO visits (code_id, occurred_at, device_hash, ip_hmac, key_version, browser_family)
      SELECT ${codes.ALEX}, ${START}::timestamptz - n * interval '1 second', md5(n::text) || md5('x' || n),
        md5('ip' || n) || md5(n::text), 3, 'chrome'
      FROM generate_series(1, 20000) n
    `;
    await db.sql`ANALYZE visits`;
    const plan = async (browser: postgres.Fragment) =>
      (await db.sql`EXPLAIN SELECT 1 FROM visits WHERE code_id = ${codes.ALEX} AND ${browser}`)
        .map((line) => line['QUERY PLAN'])
        .join('\n');
    const hash = deviceHash(newDeviceId());
    expect(await plan(db.sql`device_hash = ${hash}`)).toContain('visits_device');
    expect(await plan(db.sql`ip_hmac = ${hash}`)).toContain('visits_address');
  });
});
