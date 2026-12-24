import { deviceHash, generateKeyEntry, hashIp, newDeviceId, parseKeyring } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { seedCreator, useMigratedDatabase } from './test-helpers';
import { foldVisits, recordVisit, type Visit, type Visitor, type VisitOptions } from './visits';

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
    return (
      visit: Partial<Visit> = {},
      options: Partial<VisitOptions> = {},
      who: Partial<Visitor> = {},
    ) =>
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
        { isStreamer: false, ipHashes: [hashIp(keyring, ip).hash], ...who },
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
      from_viewer: true,
    });
  });

  describe('tells a viewer from the streamer themself (10.3, 12.2, P18)', () => {
    const HOME = '198.51.100.61';
    const OLD_KEY = parseKeyring(generateKeyEntry(2), { min: 32, max: 64 }, 'IP_HASH_KEYS');
    const daysAgo = (n: number, hour = 12) => new Date(Date.UTC(2027, 2, 1 - n, hour));
    /** The streamer's dashboard was opened from here. */
    const sighted = async (what: { ip?: string; device?: string }, at: Date, of = 'maya') => {
      const hash = what.device ?? hashIp(keyring, what.ip ?? HOME).hash;
      await db.sql`
        INSERT INTO account_sightings (user_id, kind, value_hash, key_version, seen_at)
        SELECT user_id, ${what.device ? 'device' : 'ip'}, ${hash}, ${what.device ? null : 3}, ${at}
        FROM creators WHERE handle = ${of}
      `;
    };
    /** Whether the visit counts as a viewer's. */
    const isViewer = async (
      ip: string,
      visit: Partial<Visit> = {},
      who: Partial<Visitor> = {},
    ): Promise<boolean> => {
      const given = { deviceHash: null, ip: hashIp(keyring, ip), ...visit };
      expect(await visitor(ip)(given, { knownBy: null }, who)).toBe(true);
      const [row] = await db.sql<{ from_viewer: boolean }[]>`
        SELECT from_viewer FROM visits ORDER BY id DESC LIMIT 1
      `;
      return row?.from_viewer ?? false;
    };

    beforeEach(async () => {
      await db.sql`DELETE FROM account_sightings`;
    });

    it('by who is signed in on the browser', async () => {
      expect(await isViewer(HOME)).toBe(true);
      expect(await isViewer(HOME, {}, { isStreamer: true })).toBe(false);
    });

    it('by an address their dashboard was opened from in the last 30 days', async () => {
      await sighted({ ip: HOME }, daysAgo(31, 23));
      expect(await isViewer(HOME)).toBe(true);
      // The first sighting of a day stands for all of it.
      await sighted({ ip: HOME }, daysAgo(30, 0));
      expect(await isViewer(HOME)).toBe(false);
      // Whichever of their codes and links it is; and nobody else's.
      expect(await isViewer(HOME, { gameSlug: null, tag: 'profile' })).toBe(false);
      expect(await isViewer(HOME, { codeId: codes.ALEX })).toBe(true);
      expect(await isViewer('198.51.100.62')).toBe(true);
    });

    it('also by the key of last month, with which their dashboard may have noted it', async () => {
      const old = hashIp(OLD_KEY, HOME).hash;
      const now = hashIp(keyring, HOME).hash;
      await db.sql`
        INSERT INTO account_sightings (user_id, kind, value_hash, key_version, seen_at)
        SELECT user_id, 'ip', ${old}, 2, ${daysAgo(3)} FROM creators WHERE handle = 'maya'
      `;
      expect(await isViewer(HOME, {}, { ipHashes: [now] })).toBe(true);
      expect(await isViewer(HOME, {}, { ipHashes: [now, old] })).toBe(false);
    });

    it('by their own devices, once visits have an ID', async () => {
      const [own, other] = [deviceHash(newDeviceId()), deviceHash(newDeviceId())];
      await sighted({ device: own }, daysAgo(80));
      await sighted({ device: other }, daysAgo(1), 'alex');
      const away = '192.0.2.200';
      expect(await isViewer(away, { deviceHash: own })).toBe(false);
      expect(await isViewer(away, { deviceHash: own, codeId: codes.ALEX })).toBe(true);
      expect(await isViewer(away, { deviceHash: other })).toBe(true);
      const noAddress = { ip: null };
      expect(await isViewer(away, { ...noAddress, deviceHash: own }, { ipHashes: [] })).toBe(false);
      expect(await isViewer(away, { ...noAddress, deviceHash: other }, { ipHashes: [] })).toBe(
        true,
      );
    });

    it('and says nothing of a visit it knows nothing about', async () => {
      expect(await isViewer(HOME, { ip: null }, { ipHashes: [] })).toBe(false);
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

/** What stays of visits once they are old (plan 10.6, P20; migration 0057), as the app role. */
describe('old visits', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  const codes: string[] = [];
  const DAY = new Date('2027-03-01T00:00:00Z');
  const minutes = (n: number) => new Date(DAY.getTime() + n * 60_000);

  beforeAll(async () => {
    app = postgres(db.url, {
      max: 6,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    for (const code of ['MAYA', 'ALEX']) {
      const { creatorId } = await seedCreator(db.sql, code.toLowerCase());
      const [row] = await db.sql<{ id: string }[]>`
        INSERT INTO creator_codes (code, creator_id, is_primary) VALUES (${code}, ${creatorId}, true)
        RETURNING id
      `;
      codes.push(row?.id ?? '');
    }
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  beforeEach(async () => {
    await db.sql`TRUNCATE visits, visit_totals`;
  });

  const visit = async (
    at: Date,
    { code = 'MAYA', tag = null as string | null, game = null as string | null, times = 1 } = {},
  ) => {
    await app`
      INSERT INTO visits (code_id, tracking_tag, game_id, occurred_at, ip_hmac, key_version,
                          browser_family)
      SELECT ${codes[code === 'MAYA' ? 0 : 1] ?? ''}, ${tag},
             (SELECT id FROM games WHERE slug = ${game}), ${at}, repeat('ab', 32), 1, 'chrome'
      FROM generate_series(1, ${times})
    `;
  };
  /** How many visits there were of each kind, read as whoever shows them would. */
  const counted = async () => {
    const rows = await app`
      SELECT cc.code, v.tracking_tag AS tag, g.slug AS game, v.day::text, sum(v.visits)::int AS n
      FROM visit_counts v JOIN creator_codes cc ON cc.id = v.code_id
      LEFT JOIN games g ON g.id = v.game_id
      GROUP BY 1, 2, 3, 4 ORDER BY 1, 2 NULLS FIRST, 3 NULLS FIRST, 4
    `;
    return rows.map(({ code, tag, game, day, n }) => [code, tag, game, day, n] as const);
  };
  const lines = async () => {
    const [row] = await db.sql<{ log: number; totals: number }[]>`
      SELECT (SELECT count(*)::int FROM visits) AS log,
             (SELECT count(*)::int FROM visit_totals) AS totals
    `;
    return row;
  };

  it('are only counted from then on, by code, tag, game and day', async () => {
    // Midnight in UTC parts two days, whatever the server's own time is.
    await visit(minutes(-1), { game: 'horror' });
    await visit(minutes(0), { game: 'horror', times: 2 });
    await visit(minutes(5), { game: 'horror', tag: 'video-12' });
    await visit(minutes(5), { game: 'szr' });
    await visit(minutes(6), { times: 3 });
    await visit(minutes(7), { code: 'ALEX' });
    await visit(minutes(60), { times: 4 });
    const before = [
      ['ALEX', null, null, '2027-03-01', 1],
      ['MAYA', null, null, '2027-03-01', 7],
      ['MAYA', null, 'horror', '2027-02-28', 1],
      ['MAYA', null, 'horror', '2027-03-01', 2],
      ['MAYA', null, 'szr', '2027-03-01', 1],
      ['MAYA', 'video-12', 'horror', '2027-03-01', 1],
    ];
    expect(await counted()).toEqual(before);

    expect(await foldVisits(app, { before: minutes(60), limit: 100 })).toBe(9);
    expect(await lines()).toEqual({ log: 4, totals: 6 });
    expect(await counted()).toEqual(before);
    // The same day again, onto the totals there are: those with no tag and no game as well.
    expect(await foldVisits(app, { before: minutes(61), limit: 100 })).toBe(4);
    expect(await foldVisits(app, { before: minutes(61), limit: 100 })).toBe(0);
    expect(await lines()).toEqual({ log: 0, totals: 6 });
    expect(await counted()).toEqual(before);
    const [total] = await db.sql`SELECT * FROM visit_totals WHERE tracking_tag IS NOT NULL`;
    expect(Object.keys(total ?? {}).sort()).toEqual(
      ['code_id', 'day', 'game_id', 'tracking_tag', 'visits'].sort(),
    );
  });

  it('are taken the oldest first, a few at a time', async () => {
    for (const at of [3, 1, 2]) await visit(minutes(at), { tag: `t${at}` });
    expect(await foldVisits(app, { before: minutes(10), limit: 2 })).toBe(2);
    const left = await db.sql`SELECT tracking_tag AS tag FROM visits`;
    expect(left.map(({ tag }) => tag as string)).toEqual(['t3']);
  });

  it('are counted once each when two runs come at once, and one that stops counts none', async () => {
    for (const [n, tag] of [null, 'a', 'b', 'c'].entries()) {
      await visit(minutes(n), { tag, times: 60 });
      await visit(minutes(4 - n), { tag, code: 'ALEX', times: 60 });
    }
    const before = await counted();
    let folded = 0;
    while (folded < 480) {
      const runs = [7, 40, 25, 60].map((limit) => foldVisits(app, { before: minutes(10), limit }));
      folded += (await Promise.all(runs)).reduce((sum, n) => sum + n, 0);
      expect(await counted()).toEqual(before);
    }
    expect(await lines()).toEqual({ log: 0, totals: 8 });

    await visit(minutes(1));
    const stopped = app.begin(async (tx) => {
      expect(
        await foldVisits(tx as unknown as postgres.Sql, { before: minutes(10), limit: 9 }),
      ).toBe(1);
      throw new Error('the worker stops');
    });
    await expect(stopped).rejects.toThrow('the worker stops');
    expect(await lines()).toEqual({ log: 1, totals: 8 });
  });

  it('leave totals the app may only add to', async () => {
    await visit(minutes(1));
    await foldVisits(app, { before: minutes(10), limit: 9 });
    await expect(app`DELETE FROM visit_totals`).rejects.toThrow(/permission denied/);
    await expect(app`UPDATE visit_totals SET day = day + 1`).rejects.toThrow(/permission denied/);
  });

  it('are found by an index', async () => {
    await db.sql`
      INSERT INTO visits (code_id, occurred_at)
      SELECT ${codes[0] ?? ''}, ${DAY}::timestamptz + n * interval '1 minute'
      FROM generate_series(1, 20000) n
    `;
    await db.sql`ANALYZE visits`;
    const plan = await db.sql`
      EXPLAIN SELECT id FROM visits WHERE occurred_at < ${minutes(3000)} ORDER BY occurred_at LIMIT 1000
    `;
    expect(plan.map((line) => line['QUERY PLAN']).join('\n')).toContain('visits_occurred');
  });
});
