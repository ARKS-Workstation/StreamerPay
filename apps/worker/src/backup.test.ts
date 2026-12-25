import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { migrate } from '@sp/db';
import { localDirectoryStorage } from '@sp/integrations';
import { DATABASE_HOOK_TIMEOUT_MS, DEFAULT_PG_BIN, useTestDatabase } from '@sp/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { dumpDatabase, restoreDrill, WITHOUT_ROWS, type DumpManifest } from './backup';

describe('weekly dump and restore drill (plan 3.9, M0 exit)', () => {
  const db = useTestDatabase();
  let dir: string;
  let adminUrl: string;
  const pgBin = process.env.PG_BIN ?? DEFAULT_PG_BIN;

  beforeAll(async () => {
    await migrate(db.url);
    dir = await mkdtemp(join(tmpdir(), 'sp-backup-test-'));
    const admin = new URL(db.url);
    admin.pathname = '/postgres';
    adminUrl = admin.toString();
    // Some data across ours and the job queue's schemas.
    for (let i = 0; i < 25; i += 1) {
      await db.sql`
        INSERT INTO users (email, email_normalized)
        VALUES (${`fan${i}@example.test`}, ${`fan${i}@example.test`})
      `;
    }
    await db.sql`
      INSERT INTO suppressions (email_normalized, reason, source)
      VALUES ('gone@example.test', 'bounce', 'resend:msg_1')
    `;
    // And what YouTube said of a video, which a dump must not keep for longer than we may.
    await db.sql`
      WITH creator AS (
        INSERT INTO creators (user_id, handle)
        SELECT id, 'maya' FROM users WHERE email = 'fan0@example.test' RETURNING id
      ), video AS (
        INSERT INTO videos (creator_id, platform, platform_channel_id, platform_video_id, title,
                            evidence)
        SELECT id, 'youtube', ${`UC${'b'.repeat(22)}`}, 'backedup001', 'NightShift, part 1', '{}'
        FROM creator RETURNING id, creator_id
      )
      INSERT INTO recaps (creator_id, video_id, made_at) SELECT creator_id, id, now() FROM video
    `;
  }, DATABASE_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('dumps with a manifest of row counts, and the drill restores it with every count equal', async () => {
    const storage = localDirectoryStorage(join(dir, 'backups'));
    const manifest = await dumpDatabase({
      databaseUrl: db.url,
      storage,
      pgBin,
      now: new Date('2027-12-05T02:23:00Z'),
    });
    expect(manifest.dumpKey).toBe('dumps/20271205T022300Z.dump');
    expect(manifest.bytes).toBeGreaterThan(1000);
    const count = (table: string) =>
      manifest.tables.find((t) => t.schema === 'public' && t.table === table)?.rows;
    expect(count('users')).toBe(25);
    expect(count('suppressions')).toBe(1);
    expect(count('runtime_switches')).toBeGreaterThan(0);
    // The drill below finds none in the restored database either.
    expect(await db.sql`SELECT 1 FROM videos JOIN recaps ON video_id = videos.id`).toHaveLength(1);
    expect([count('videos'), count('recaps')]).toEqual([0, 0]);
    // A row that refers to one that is left out would stop a restore.
    const refer = await db.sql<{ name: string }[]>`
      SELECT DISTINCT conrelid::regclass::text AS name FROM pg_constraint
      WHERE contype = 'f' AND confrelid::regclass::text = ANY (${[...WITHOUT_ROWS]})
    `;
    expect(refer.filter(({ name }) => !WITHOUT_ROWS.includes(name))).toEqual([]);
    expect(manifest.tables.some((t) => t.schema === 'pgboss')).toBe(true);
    expect((await storage.list('dumps/')).map((o) => o.key)).toEqual([
      'dumps/20271205T022300Z.dump',
      'dumps/20271205T022300Z.json',
    ]);

    const result = await restoreDrill({ adminUrl, storage, pgBin });
    expect(result).toMatchObject({
      ok: true,
      dumpKey: manifest.dumpKey,
      tables: manifest.tables.length,
      mismatches: [],
    });
    // The scratch database is gone afterwards.
    const [left] = await db.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_database WHERE datname = ${result.database}
    `;
    expect(left?.n).toBe(0);
  }, 120_000);

  it('deletes the dumps that would be too old before the next one, and nothing else', async () => {
    const storage = localDirectoryStorage(join(dir, 'old'));
    const dump = (now: Date) => dumpDatabase({ databaseUrl: db.url, storage, pgBin, now });
    const names = async () => (await storage.list('')).map(({ key }) => key);
    for (const name of ['20270101T022300Z', '20270912T022259Z', '20270912T022300Z']) {
      await storage.put(`dumps/${name}.dump`, Buffer.from('x'));
      await storage.put(`dumps/${name}.json`, Buffer.from('{}'));
    }
    await storage.put('closed/20270101T000000Z-x.json', Buffer.from('{}'));
    // 83 days after the last two, and so 90 days when the next dump comes.
    await dump(new Date('2027-12-04T02:23:00Z'));
    expect(await names()).toEqual([
      'closed/20270101T000000Z-x.json',
      ...['20270912T022300Z', '20271204T022300Z'].flatMap((name) => [
        `dumps/${name}.dump`,
        `dumps/${name}.json`,
      ]),
    ]);
  }, 120_000);

  it('restores the latest dump, and fails when a count differs', async () => {
    const storage = localDirectoryStorage(join(dir, 'tampered'));
    await dumpDatabase({
      databaseUrl: db.url,
      storage,
      pgBin,
      now: new Date('2027-12-12T02:23:00Z'),
    });
    await db.sql`
      INSERT INTO users (email, email_normalized) VALUES ('late@example.test', 'late@example.test')
    `;
    const latest = await dumpDatabase({
      databaseUrl: db.url,
      storage,
      pgBin,
      now: new Date('2027-12-19T02:23:00Z'),
    });
    // A manifest that does not match its dump (here edited by hand) fails the drill.
    const manifestKey = 'dumps/20271219T022300Z.json';
    const edited: DumpManifest = JSON.parse((await storage.get(manifestKey)).toString());
    const users = edited.tables.find((t) => t.schema === 'public' && t.table === 'users');
    if (users) users.rows += 1;
    await storage.put(manifestKey, Buffer.from(JSON.stringify(edited)));

    const result = await restoreDrill({ adminUrl, storage, pgBin });
    expect(result.dumpKey).toBe(latest.dumpKey);
    expect(result.ok).toBe(false);
    expect(result.mismatches).toEqual([
      { schema: 'public', table: 'users', expected: 27, found: 26 },
    ]);
  }, 120_000);

  it('refuses to drill without a finished dump', async () => {
    const empty = localDirectoryStorage(join(dir, 'empty'));
    await expect(restoreDrill({ adminUrl, storage: empty, pgBin })).rejects.toThrow(
      'no finished dump to restore',
    );
  });
});
