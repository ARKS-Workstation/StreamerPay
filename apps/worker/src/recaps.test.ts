import { migrate, streamerRecaps } from '@sp/db';
import { seedStreamer, type SeededStreamer } from '@sp/db/fixtures';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { JobContext } from './jobs';
import { recapJob, runRecaps } from './recaps';

const NOW = new Date('2027-05-10T22:00:00Z');
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

/** The job that makes recaps (plan 9.10). What is in one, and who has one, is tested in @sp/db. */
describe('making the recaps that are due', () => {
  const db = useTestDatabase();
  let sql: postgres.Sql;
  let made = 0;

  beforeAll(async () => {
    await migrate(db.url);
    sql = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    await db.sql`
      UPDATE games SET status = 'on_sale', notify_closed_at = ${at(-90 * 1440)}
      WHERE slug = 'horror'
    `;
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(() => sql.end({ timeout: 5 }));
  beforeEach(async () => {
    await db.sql`DELETE FROM streams`;
    await db.sql`DELETE FROM videos`;
  });

  const streamer = async () => {
    const one = await seedStreamer(db.sql, `made_${(made += 1)}`);
    await db.sql`UPDATE creators SET created_at = ${at(-80 * 1440)} WHERE id = ${one.creatorId}`;
    return one;
  };
  const streamed = async ({ creatorId }: SeededStreamer, endedAt: number) => {
    await db.sql`
      WITH stream AS (
        INSERT INTO streams (creator_id, platform, platform_channel_id, platform_stream_id, game_id,
                             started_at, ended_at, evidence)
        SELECT ${creatorId}, 'twitch', '77', ${`made-${(made += 1)}`}, id, ${at(endedAt - 90)},
               ${at(endedAt)}, '{}' FROM games WHERE slug = 'horror' RETURNING id
      )
      INSERT INTO stream_followups (stream_id, kind, due_at)
      SELECT id, 'recap', ${at(endedAt + 60)} FROM stream
    `;
  };
  const latest = async ({ creatorId }: SeededStreamer) =>
    (await streamerRecaps(sql, { creatorId, now: NOW }, { latest: true }))[0]?.platform ?? null;

  it('makes one for every stream that ended an hour ago, and for every new video', async () => {
    const [maya, alex, soon] = [await streamer(), await streamer(), await streamer()];
    await streamed(maya, -60);
    await streamed(soon, -59);
    await db.sql`
      INSERT INTO videos (creator_id, platform, platform_channel_id, platform_video_id, game_id,
                          published_at, evidence, link_status)
      SELECT ${alex.creatorId}, 'youtube', ${`UC${'m'.repeat(22)}`}, 'madevideo01', id, ${at(-40)},
             ${db.sql.json({ seen: [{ by: 'title', at: at(-40) }] })}, 'ok'
      FROM games WHERE slug = 'horror'
    `;
    const lines: unknown[] = [];
    const context = { log: { info: (...line: unknown[]) => lines.push(line) } };
    const job = recapJob({ sql, clock: () => NOW });
    for (let run = 0; run < 2; run += 1) {
      await job.handler({}, context as unknown as JobContext);
    }
    expect(lines).toEqual([[{ streams: 1, videos: 1 }, 'made recaps']]);
    expect([await latest(maya), await latest(alex), await latest(soon)]).toEqual([
      ...['twitch', 'youtube', null],
    ]);
  });

  it('goes on to the others when one cannot be made, and fails', async () => {
    const [broken, fine] = [await streamer(), await streamer()];
    for (const one of [broken, fine]) await streamed(one, -60);
    await db.sql.unsafe(`
      CREATE FUNCTION refuse_one() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.creator_id = '${broken.creatorId}' THEN RAISE EXCEPTION 'refused by the test'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER refuse_one BEFORE INSERT ON recaps FOR EACH ROW EXECUTE FUNCTION refuse_one();
    `);
    const { failures, ...counts } = await runRecaps({ sql, clock: () => NOW });
    expect(counts).toEqual({ streams: 1, videos: 0 });
    expect(failures).toHaveLength(1);
    const context = { log: { info: () => undefined } } as unknown as JobContext;
    await expect(recapJob({ sql, clock: () => NOW }).handler({}, context)).rejects.toThrow(
      'a recap could not be made',
    );
    // It is still due.
    await db.sql`DROP TRIGGER refuse_one ON recaps`;
    expect(await runRecaps({ sql, clock: () => NOW })).toEqual({
      ...{ streams: 1, videos: 0, failures: [] },
    });
    expect(await latest(broken)).toBe('twitch');
  });
});
