import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { listAuditRecords } from './audit';
import { listGameDetection, setGameDetection, type GameDetectionSettings } from './game-detection';
import { useMigratedDatabase } from './test-helpers';

const NOW = new Date('2027-01-04T09:00:00.000Z');
const FOUNDER = '01900000-0000-7000-8000-0000000000f1';

/** How a game's streams are found (plan 10.1), set by the console as the application role. */
describe('the IDs and names a game’s streams are found by', () => {
  const db = useMigratedDatabase();
  let sql: postgres.Sql;

  beforeAll(() => {
    sql = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(() => sql.end({ timeout: 5 }));
  beforeEach(async () => {
    await db.sql`
      UPDATE games SET igdb_id = NULL, twitch_category_id = NULL, stream_names = '{}',
        last_chapter = NULL
    `;
  });

  const set = (slug: string, settings: Partial<GameDetectionSettings> = {}) =>
    setGameDetection(
      sql,
      slug,
      { ...nothing, ...settings },
      { founderId: FOUNDER, reason: 'The names are final', now: NOW },
    );
  const nothing = { igdbId: null, twitchCategoryId: null, streamNames: [], lastChapter: null };
  const horror = {
    ...{ igdbId: 301_204, twitchCategoryId: '1690801234', streamNames: ['Night Shift'] },
    lastChapter: 'ch9',
  };

  it('are empty until the founders fill them in', async () => {
    expect(await listGameDetection(sql)).toEqual([
      { slug: 'horror', title: 'Horror game', ...nothing },
      { slug: 'cozy', title: 'Cozy platformer', ...nothing },
      { slug: 'szr', title: 'SZR racing', ...nothing },
    ]);
  });

  it('are set with a reason, in the audit log with what they were', async () => {
    await set('horror', horror);
    expect((await listGameDetection(sql))[0]).toMatchObject({ slug: 'horror', ...horror });
    // Once more changes nothing, and is not worth a line.
    await expect(set('horror', horror)).rejects.toMatchObject({ code: 'unchanged' });
    await set('horror', { ...horror, twitchCategoryId: null });
    const log = await listAuditRecords(db.sql, { search: 'game:horror' });
    expect(log).toMatchObject([
      { before: horror, after: { ...horror, twitchCategoryId: null } },
      {
        at: NOW,
        actor: `founder:${FOUNDER}`,
        action: 'game.set_detection',
        reason: 'The names are final',
        before: nothing,
        after: horror,
      },
    ]);
  });

  it('belong to one game each', async () => {
    await set('horror', horror);
    await expect(set('szr', { igdbId: 301_204 })).rejects.toMatchObject({
      code: 'igdb_taken',
      message: 'Horror game has this IGDB ID.',
    });
    await expect(set('szr', { twitchCategoryId: '1690801234' })).rejects.toMatchObject({
      code: 'category_taken',
      message: 'Horror game has this category.',
    });
    await expect(set('chess')).rejects.toMatchObject({ code: 'unknown_game' });
    // Moved to the other game, at once or by two founders at the same moment.
    await set('horror');
    const both = await Promise.allSettled([set('cozy', horror), set('szr', horror)]);
    expect(both.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    const refused = both.find((one) => one.status === 'rejected');
    expect(refused?.reason).toMatchObject({ code: 'igdb_taken' });
  });

  it('are checked by the database too, and never stand in the way of a checkout', async () => {
    const refused = [
      [() => sql`UPDATE games SET twitch_category_id = 'horror' WHERE slug = 'szr'`, /check/],
      [() => sql`UPDATE games SET twitch_category_id = '' WHERE slug = 'szr'`, /check/],
      [() => sql`UPDATE games SET igdb_id = 0 WHERE slug = 'szr'`, /check/],
      [() => sql`UPDATE games SET igdb_id = 7`, /unique/],
      [() => sql`UPDATE games SET twitch_category_id = '7'`, /unique/],
      [() => sql`UPDATE games SET last_chapter = 'the end'`, /check/],
    ] as const;
    for (const [update, problem] of refused) await expect(update()).rejects.toThrow(problem);
    // An order being written holds its game's row like this until it is done.
    await db.sql.begin(async (tx) => {
      await tx`SELECT FROM games FOR KEY SHARE`;
      await set('horror', horror);
    });
    expect((await listGameDetection(sql))[0]).toMatchObject(horror);
  });
});
